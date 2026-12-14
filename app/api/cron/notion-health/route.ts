import { NextRequest, NextResponse } from "next/server";
import { checkMembershipDatabase } from "@/lib/notion-health";

// Daily check that the Notion membership database still matches what the
// membership form writes. Run by Vercel Cron (see vercel.json), which sends
// "Authorization: Bearer <CRON_SECRET>". Posts to Discord only when something
// is wrong.
export async function GET(request: NextRequest) {
    const secret = process.env.CRON_SECRET;
    if (!secret) {
        return NextResponse.json({ error: "CRON_SECRET is not configured" }, { status: 500 });
    }
    if (request.headers.get("authorization") !== `Bearer ${secret}`) {
        return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const result = await checkMembershipDatabase();

    if (!result.ok) {
        console.error("Notion membership health check failed:", result.problems);
        await notifyDiscord(result.problems);
    }

    return NextResponse.json(result, { status: result.ok ? 200 : 503 });
}

async function notifyDiscord(problems: string[]) {
    const webhookUrl = process.env.DISCORD_WEBHOOK_URL;
    if (!webhookUrl) return;

    const description = [
        "The daily check found that the Notion membership database no longer matches the website's membership form. " +
        "New applications will still be saved, but some fields may need copying across by hand until this is fixed.",
        "",
        ...problems.slice(0, 20).map((p) => `• ${p}`),
        "",
        "Fix: rename the property back in Notion, or update lib/notion-membership-schema.ts to match.",
    ].join("\n");

    try {
        const response = await fetch(webhookUrl, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                embeds: [{
                    title: "[ACTION NEEDED] Membership form ↔ Notion mismatch",
                    description: description.slice(0, 4000),
                    color: 0xcc0000,
                    timestamp: new Date().toISOString(),
                }],
            }),
        });
        if (!response.ok) console.error("Discord health-check alert failed:", response.status);
    } catch (error) {
        console.error("Error sending Discord health-check alert:", error);
    }
}
