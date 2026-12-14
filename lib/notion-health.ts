import { Client, APIErrorCode, LogLevel, isNotionClientError } from "@notionhq/client";
import {
    MEMBERSHIP_PROPERTIES,
    MembershipPropertyName,
    PropertyProblem,
    parseNotionValidationMessage,
    toNotionPropertyValue,
} from "@/lib/notion-membership-schema";

export interface HealthCheckResult {
    ok: boolean;
    // How the schema was checked: read directly, or inferred from a rejected write
    method: "read" | "probe" | "none";
    problems: string[];
}

// Never exists in the database: guarantees the probe write is rejected
const SENTINEL_PROPERTY = "__health_check_sentinel_do_not_create__";

// Checks the membership database still has every property the form writes,
// with the right types, and that the API key and database ID still work.
export async function checkMembershipDatabase(): Promise<HealthCheckResult> {
    const apiKey = process.env.NOTION_API_KEY;
    const databaseId = process.env.NOTION_DATABASE_ID;
    if (!apiKey || !databaseId) {
        return { ok: false, method: "none", problems: ["NOTION_API_KEY or NOTION_DATABASE_ID is not set"] };
    }

    // The probe below fails on purpose, so keep the SDK quiet about it
    const notion = new Client({ auth: apiKey, logLevel: LogLevel.ERROR });

    // 1. Preferred: read the schema directly. Needs the integration's
    //    "Read content" capability; without it Notion returns no properties.
    try {
        const db = await notion.databases.retrieve({ database_id: databaseId });
        const dataSourceId = "data_sources" in db ? db.data_sources?.[0]?.id : undefined;
        if (dataSourceId) {
            const ds = await notion.dataSources.retrieve({ data_source_id: dataSourceId });
            const actual = "properties" in ds ? ds.properties : {};
            if (Object.keys(actual).length > 0) {
                const problems: string[] = [];
                for (const [name, expected] of Object.entries(MEMBERSHIP_PROPERTIES)) {
                    const prop = actual[name];
                    if (!prop) problems.push(`"${name}" is missing (expected a ${expected} property)`);
                    else if (prop.type !== expected) problems.push(`"${name}" is a ${prop.type} property, expected ${expected}`);
                }
                return { ok: problems.length === 0, method: "read", problems };
            }
        }
    } catch (error) {
        const connectionProblem = describeConnectionError(error);
        if (connectionProblem) return { ok: false, method: "read", problems: [connectionProblem] };
        // Anything else (e.g. no read permission): fall through to the probe
    }

    // 2. Fallback: send writes that Notion is sure to reject (they include a
    //    property that doesn't exist). Every value is given one type, and
    //    Notion's error names each property that doesn't take that type, so
    //    nothing is created and we learn the schema. Two passes with different
    //    types, because a property that is a url accepts the url pass's value.
    const names = Object.keys(MEMBERSHIP_PROPERTIES) as MembershipPropertyName[];
    const reported = new Map<string, PropertyProblem>();

    for (const probeType of ["url", "checkbox"] as const) {
        const probeValue = probeType === "url" ? "https://example.invalid" : true;
        const properties: Record<string, unknown> = { [SENTINEL_PROPERTY]: { checkbox: true } };
        for (const name of names) properties[name] = toNotionPropertyValue(probeType, probeValue);

        try {
            await notion.pages.create({ parent: { database_id: databaseId }, properties: properties as any });
            // Should be impossible because of the sentinel property
            return { ok: false, method: "probe", problems: ["Probe write unexpectedly succeeded: check the database for a blank row"] };
        } catch (error) {
            const connectionProblem = describeConnectionError(error);
            if (connectionProblem) return { ok: false, method: "probe", problems: [connectionProblem] };

            if (!isNotionClientError(error) || error.code !== APIErrorCode.ValidationError) {
                return { ok: false, method: "probe", problems: [`Unexpected Notion error: ${error instanceof Error ? error.message : String(error)}`] };
            }
            for (const p of parseNotionValidationMessage(error.message, names)) {
                if (!reported.has(p.name)) reported.set(p.name, p);
            }
        }
    }

    const problems: string[] = [];
    for (const name of names) {
        const expected = MEMBERSHIP_PROPERTIES[name];
        const p = reported.get(name);
        if (!p) problems.push(`"${name}": Notion didn't report on this property, so it couldn't be checked`);
        else if (p.kind === "missing") problems.push(`"${name}" is missing (expected a ${expected} property)`);
        else if (p.kind === "wrong_type" && p.actualType !== expected) problems.push(`"${name}" is a ${p.actualType} property, expected ${expected}`);
    }
    return { ok: problems.length === 0, method: "probe", problems };
}

function describeConnectionError(error: unknown): string | null {
    if (!isNotionClientError(error)) return null;
    switch (error.code) {
        case APIErrorCode.Unauthorized:
            return "Notion API key is invalid or has been revoked (NOTION_API_KEY)";
        case APIErrorCode.ObjectNotFound:
            return "Membership database not found: it may have been deleted, moved, or no longer shared with the integration (NOTION_DATABASE_ID)";
        case APIErrorCode.RestrictedResource:
            return null; // missing a capability; handled by the caller
        default:
            return null;
    }
}
