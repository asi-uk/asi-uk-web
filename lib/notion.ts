import { Client, APIErrorCode, isNotionClientError } from "@notionhq/client";
import { MembershipFormDataForServices as MembershipFormData } from "@/lib/schemas/membership-form";
import {
    MEMBERSHIP_PROPERTIES,
    MembershipPropertyName,
    PropertyValue,
    parseNotionValidationMessage,
    toNotionPropertyValue,
} from "@/lib/notion-membership-schema";

// Initialize Notion client
const notion = new Client({
    auth: process.env.NOTION_API_KEY,
});

// Re-export for backwards compatibility
export type { MembershipFormData };

// A field that Notion wouldn't accept, so it was left off the database row
// and written into the page body instead.
export interface DroppedField {
    name: string;
    value: string;
    reason: string;
}

// Helper to format the full membership type string
function formatMembershipType(data: MembershipFormData): string {
    if (data.membershipCategory === "Sponsoring") {
        return "Sponsoring";
    }
    if (data.membershipType === "Organisation") {
        const orgTypeLabel = data.orgType === "ForProfit" ? "For-Profit" : "Not-for-Profit";
        return `Ordinary - Organisation (${orgTypeLabel})`;
    }
    return "Ordinary - Individual";
}

// Helper to format the applicant name
function formatApplicantName(data: MembershipFormData): string {
    return `${data.firstName} ${data.surname}`;
}

// Convert Notion page ID to a shareable URL
export function getNotionPageUrl(pageId: string): string {
    const idWithoutDashes = pageId.replace(/-/g, "");
    return `https://www.notion.so/${idWithoutDashes}`;
}

function orgTypeLabel(orgType: MembershipFormData["orgType"]): string {
    return orgType === "ForProfit" ? "For-Profit" : "Not-for-Profit";
}

// Map the form data onto Notion property names. Empty values are left out.
function buildPropertyValues(data: MembershipFormData): Partial<Record<MembershipPropertyName, PropertyValue>> {
    const values: Partial<Record<MembershipPropertyName, PropertyValue | null | undefined>> = {
        "Name": formatApplicantName(data),
        "Email": data.email,
        "Phone": data.phoneNumber,
        "Submission Date": new Date().toISOString(),
        "Status": "Pending Review",
        "Membership Category": data.membershipCategory,
        "Membership Type": formatMembershipType(data),
        "Title": data.title,
        "First Name": data.firstName,
        "Surname": data.surname,
        "Is Church Member": data.isChurchMember,
        "Privacy Accepted": data.privacyPolicyAccepted,
        "Marketing Consent": data.marketingConsent,
        "Comments": data.comments,
        "Is Church Employed": data.isChurchEmployed,
        "Local Church": data.localChurchName,
        "Pastor Name": data.localChurchPastorName,
        "Pastor Phone": data.localChurchPastorPhone,
    };

    if (data.membershipType === "Organisation") {
        Object.assign(values, {
            "Org Type": data.orgType ? orgTypeLabel(data.orgType) : undefined,
            "Org Name": data.orgName,
            "Org Legal Name": data.orgLegalName,
            "Applicant Role": data.orgApplicantRole,
            "Org Description": data.orgDescription,
            "Org Address": data.orgAddress,
            "Org Postal Address": data.orgPostalAddress,
            "Org Phone": data.orgPhone,
            "Org Email": data.orgEmail,
            "Org Employees": data.orgEmployees,
            "Org Years in Operation": data.orgYearsInOperation,
            "Org Website": data.orgWebsite,
            "Org Religious Mission": data.orgIsReligiousMission,
            "Org Church Controlled": data.orgIsChurchControlled,
            "K 05 05 Compliant": data.orgK0505IsAgreed,
        });
    }

    const result: Partial<Record<MembershipPropertyName, PropertyValue>> = {};
    for (const [name, value] of Object.entries(values) as [MembershipPropertyName, PropertyValue | null | undefined][]) {
        if (value === null || value === undefined || value === "") continue;
        result[name] = value;
    }
    return result;
}

function describeProblem(kind: string, actualType?: string): string {
    if (kind === "missing") return "property not found in Notion";
    if (kind === "wrong_type") return `property is now a ${actualType} in Notion`;
    return "Notion rejected the value";
}

// Page body listing fields that couldn't go into their columns, so nothing is lost
function droppedFieldsBlocks(dropped: DroppedField[]) {
    const text = (content: string) => [{ type: "text" as const, text: { content: content.slice(0, 2000) } }];
    return [
        {
            object: "block" as const,
            type: "callout" as const,
            callout: {
                rich_text: text(
                    "Some fields couldn't be saved to their columns because they no longer match the database. " +
                    "Copy them across by hand, and check the property names in lib/notion-membership-schema.ts.",
                ),
                icon: { type: "emoji" as const, emoji: "⚠️" as const },
                color: "yellow_background" as const,
            },
        },
        ...dropped.map((f) => ({
            object: "block" as const,
            type: "bulleted_list_item" as const,
            bulleted_list_item: { rich_text: text(`${f.name}: ${f.value}  (${f.reason})`) },
        })),
    ];
}

const MAX_ATTEMPTS = 3;

export async function createMembershipApplication(data: MembershipFormData): Promise<{
    success: boolean;
    pageId?: string;
    error?: string;
    droppedFields?: DroppedField[];
}> {
    const databaseId = process.env.NOTION_DATABASE_ID;

    if (!databaseId) {
        return { success: false, error: "Notion database ID not configured" };
    }

    if (!process.env.NOTION_API_KEY) {
        return { success: false, error: "Notion API key not configured" };
    }

    const values = buildPropertyValues(data);
    const dropped: DroppedField[] = [];

    // Numbers that don't parse can't go in a number column: keep them as text in the page body
    for (const name of Object.keys(values) as MembershipPropertyName[]) {
        if (MEMBERSHIP_PROPERTIES[name] === "number" && !Number.isFinite(parseInt(String(values[name]), 10))) {
            dropped.push({ name, value: String(values[name]), reason: "not a number" });
            delete values[name];
        }
    }

    // Try to create the page. If Notion rejects some properties (renamed,
    // deleted or retyped in Notion), drop just those and try again, rather than
    // losing the whole entry.
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        const properties: Record<string, any> = {};
        for (const [name, value] of Object.entries(values) as [MembershipPropertyName, PropertyValue][]) {
            const type = MEMBERSHIP_PROPERTIES[name];
            properties[name] = toNotionPropertyValue(type, type === "number" ? parseInt(String(value), 10) : value);
        }

        try {
            const response = await notion.pages.create({
                parent: { database_id: databaseId },
                properties,
                ...(dropped.length > 0 ? { children: droppedFieldsBlocks(dropped) } : {}),
            });

            if (dropped.length > 0) {
                console.warn("Notion entry created without some fields:", dropped.map((f) => f.name).join(", "));
            }
            return { success: true, pageId: response.id, droppedFields: dropped };
        } catch (error) {
            const isValidationError = isNotionClientError(error) && error.code === APIErrorCode.ValidationError;
            const problems = isValidationError
                ? parseNotionValidationMessage(error.message, Object.keys(values))
                : [];

            if (problems.length === 0 || attempt === MAX_ATTEMPTS) {
                console.error("Notion API error:", error);
                return {
                    success: false,
                    error: error instanceof Error ? error.message : "Failed to create Notion entry",
                    droppedFields: dropped,
                };
            }

            console.warn(`Notion rejected ${problems.length} field(s); retrying without them:`, error.message);
            for (const p of problems) {
                const name = p.name as MembershipPropertyName;
                dropped.push({ name, value: String(values[name]), reason: describeProblem(p.kind, p.actualType) });
                delete values[name];
            }
        }
    }

    // Unreachable: the loop always returns
    return { success: false, error: "Failed to create Notion entry" };
}
