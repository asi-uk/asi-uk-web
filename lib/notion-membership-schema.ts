// Single source of truth for the Notion membership database's properties.
// The form submission (lib/notion.ts) and the daily health check
// (lib/notion-health.ts) both read from this list, so if a property is
// renamed in Notion, update it here and both stay in step.

export type NotionPropertyType =
    | "title"
    | "rich_text"
    | "email"
    | "phone_number"
    | "date"
    | "select"
    | "checkbox"
    | "number"
    | "url";

export const MEMBERSHIP_PROPERTIES = {
    "Name": "title",
    "Email": "email",
    "Phone": "phone_number",
    "Submission Date": "date",
    "Status": "select",
    "Membership Category": "select",
    "Membership Type": "rich_text",
    "Title": "select",
    "First Name": "rich_text",
    "Surname": "rich_text",
    "Is Church Member": "select",
    "Privacy Accepted": "checkbox",
    "Marketing Consent": "checkbox",
    "Comments": "rich_text",
    "Is Church Employed": "select",
    "Local Church": "rich_text",
    "Pastor Name": "rich_text",
    "Pastor Phone": "rich_text",
    "Org Type": "select",
    "Org Name": "rich_text",
    "Org Legal Name": "rich_text",
    "Applicant Role": "rich_text",
    "Org Description": "rich_text",
    "Org Address": "rich_text",
    "Org Postal Address": "rich_text",
    "Org Phone": "phone_number",
    "Org Email": "email",
    "Org Employees": "number",
    "Org Years in Operation": "number",
    "Org Website": "url",
    "Org Religious Mission": "select",
    "Org Church Controlled": "select",
    "K 05 05 Compliant": "select",
} as const satisfies Record<string, NotionPropertyType>;

export type MembershipPropertyName = keyof typeof MEMBERSHIP_PROPERTIES;

export type PropertyValue = string | number | boolean;

// Build the Notion API shape for a value, based on the property's type.
export function toNotionPropertyValue(type: NotionPropertyType, value: PropertyValue): Record<string, unknown> {
    switch (type) {
        case "title":
            return { title: [{ text: { content: String(value) } }] };
        case "rich_text":
            return { rich_text: [{ text: { content: String(value) } }] };
        case "email":
            return { email: String(value) };
        case "phone_number":
            return { phone_number: String(value) };
        case "date":
            return { date: { start: String(value) } };
        case "select":
            return { select: { name: String(value) } };
        case "checkbox":
            return { checkbox: Boolean(value) };
        case "number":
            return { number: Number(value) };
        case "url":
            return { url: String(value) };
    }
}

export interface PropertyProblem {
    name: string;
    kind: "missing" | "wrong_type" | "invalid_value";
    // The type Notion says the property has, when kind is "wrong_type"
    actualType?: string;
}

// Notion's validation_error message lists each bad property in its own
// sentence, e.g. "Status is not a property that exists. Name is expected to
// be title." This picks out the sentences about the given property names.
export function parseNotionValidationMessage(message: string, names: readonly string[]): PropertyProblem[] {
    const problems: PropertyProblem[] = [];
    for (const name of names) {
        // Anchor to the start of a sentence so "Phone" doesn't match "Org Phone"
        const start = `(?:^|\\. )${escapeRegExp(name)}`;
        if (new RegExp(`${start} is not a property that exists`).test(message)) {
            problems.push({ name, kind: "missing" });
            continue;
        }
        const match = message.match(new RegExp(`${start} is expected to be (\\w+)`));
        if (match) {
            problems.push({ name, kind: "wrong_type", actualType: match[1] });
            continue;
        }
        // Request-shape errors, e.g. "body.properties.Org Website.url should be ..."
        if (message.includes(`body.properties.${name}.`)) {
            problems.push({ name, kind: "invalid_value" });
        }
    }
    return problems;
}

function escapeRegExp(s: string): string {
    return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
