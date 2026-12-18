import { describe, expect, it } from "vitest";
import { type AuditRow, type AuditSummary, audit, auditBatch, auditSummary } from "../src/modules/audit.js";
import { entry } from "../src/modules/entry.js";
import { meta } from "../src/modules/meta.js";
import { type FakeItem, harness, textOf, valid } from "./helpers.js";

const body = (text: string) => [{ _type: "block", style: "normal", children: [{ _type: "span", text }] }];
const seo = (title: string | null, description: string | null, noIndex = false) => ({ title, description, image: null, canonical: null, noIndex });

function content(): Record<string, FakeItem[]> {
	const posts: FakeItem[] = [];
	for (let n = 1; n <= 93; n++) posts.push({ id: `p${n}`, slug: `post-${n}`, data: { title: `Post number ${n}`, excerpt: `Summary of post ${n}.`, content: body(`Text of post ${n}.`) } });
	posts[0]!.seo = seo("Shared title", "A description nobody else has.");
	posts[1]!.seo = seo("Shared title", "The same description.");
	posts[2]!.seo = seo("A title of its own", "The same description.");
	posts[3]!.seo = seo(null, null, true);
	posts[4] = { id: "p5", slug: "post-5", data: { title: "No summary here", content: body("Short.") } };
	posts.push({ id: "draft", slug: "draft", status: "draft", data: { title: "Not published" } });
	const pages: FakeItem[] = [
		{ id: "home", slug: "home", data: { title: "Home", excerpt: "Welcome." } },
		{ id: "about", slug: "about", data: { title: "About us", excerpt: "Who we are." } },
	];
	return { posts, pages, secret: [{ id: "s1", data: { title: "Hidden collection" } }] };
}

const site = (options: Parameters<typeof harness>[1] = {}) =>
	harness([meta, entry, audit], {
		collections: [
			{ slug: "posts", label: "Posts" },
			{ slug: "pages", label: "Pages" },
			{ slug: "secret", label: "Secret", hidden: true },
		],
		content: content(),
		...options,
	});

type Site = ReturnType<typeof site>;
const cron = (h: Site) => h.built.hooks.cron({ name: "audit-scan" }, h.ctx);
const rowsOf = (h: Site) => new Map([...h.ctx.collection("audit").data.entries()].map(([id, row]) => [id, { ...(row as AuditRow), scannedAt: "" }]));
const underWay = (h: Site) => h.ctx.kv.get("audit:cursor");
const table = (response: { blocks: Array<{ type: string }> }) => response.blocks.find((block) => block.type === "table") as unknown as { rows: Array<Record<string, any>>; next_cursor?: string };

async function scanAll(h: Site): Promise<number> {
	let runs = 0;
	do {
		await cron(h);
		runs++;
	} while ((await underWay(h)) && runs < 20);
	return runs;
}

describe("site scan", () => {
	it("is cut into several runs and ends with the same rows as one long run", async () => {
		const h = site();
		await cron(h);
		expect(h.ctx.collection("audit").data.size).toBe(42);
		expect(await underWay(h)).toMatchObject({ done: 42 });
		expect(await auditSummary(h.ctx)).toBeNull();
		const runs = 1 + (await scanAll(h));
		expect(runs).toBe(3);

		const whole = site();
		expect(await auditBatch(whole.ctx, whole.env, { items: 10_000, ms: 60_000 })).toEqual({ finished: true, done: 95 });
		expect(rowsOf(h)).toEqual(rowsOf(whole));
		// Published entries of visible collections only.
		expect(h.ctx.collection("audit").data.size).toBe(95);
		expect(h.ctx.collection("audit").data.has("posts:draft")).toBe(false);
		expect(h.ctx.collection("audit").data.has("secret:s1")).toBe(false);
		expect(await underWay(h)).toBeNull();
	});

	it("waits a day after a full pass, then scans again and drops entries that are gone", async () => {
		const h = site();
		await scanAll(h);
		const first = (await auditSummary(h.ctx))!;
		expect(first.entries).toBe(95);

		h.ctx.items.posts = h.ctx.items.posts!.filter((item) => item.id !== "p9");
		await cron(h);
		expect(await underWay(h)).toBeNull();
		expect(h.ctx.collection("audit").data.has("posts:p9")).toBe(true);

		await h.ctx.kv.set("audit:summary", { ...first, scannedAt: new Date(Date.now() - 25 * 3600 * 1000).toISOString() });
		await new Promise((resolve) => setTimeout(resolve, 3));
		await scanAll(h);
		expect(h.ctx.collection("audit").data.has("posts:p9")).toBe(false);
		expect((await auditSummary(h.ctx))!.entries).toBe(94);
	});

	it("reports progress from the button and finishes on later presses", async () => {
		const h = site();
		const first = await h.press("/", "audit:scan");
		expect(first.toast).toBeUndefined();
		// Rendering the page after the press carried the scan on by another batch.
		expect(textOf(first)).toContain("Scanning the site");
		expect(textOf(first)).toContain("82 entries checked so far.");
		expect(textOf(first)).not.toContain("not been scanned");
		expect(textOf(first)).toContain("Continue the scan");
		valid(first);
		const last = await h.press("/", "audit:scan");
		expect(last.toast).toEqual({ type: "success", message: "Scan complete: 95 entries" });
		// The outcome sits under the page heading, not above it.
		expect(last.blocks.slice(0, 2).map((block) => block.type)).toEqual(["header", "banner"]);
		// A later scan counts against the entries the last one found.
		const again = await h.press("/", "audit:scan");
		expect(again.toast).toBeUndefined();
		expect(textOf(again)).toContain("Scanning again: 82 of 95.");
		expect(textOf(again)).toContain("Continue the scan");
		// Every entry checked, only the tally left (another run holds the scan): the button says so.
		const cursor = (await h.ctx.kv.get<{ done: number }>("audit:cursor"))!;
		await h.ctx.kv.set("audit:cursor", { ...cursor, done: 95 });
		await h.ctx.kv.set("audit:lease", { token: "other", until: Date.now() + 30_000 });
		const tally = await h.page("/");
		expect(textOf(tally)).toContain("Scanning again: 95 of 95.");
		expect(textOf(tally)).toContain("Finish the scan");
		expect(textOf(tally)).not.toContain("Continue the scan");
	});
});

describe("findings", () => {
	it("finds duplicate titles and descriptions, missing descriptions and hidden entries", async () => {
		const h = site();
		await scanAll(h);
		const summary = (await auditSummary(h.ctx))!;
		const count = (id: string) => summary.findings.find((finding) => finding.id === id)?.count ?? 0;
		expect(count("duplicate-titles")).toBe(2);
		expect(count("duplicate-descriptions")).toBe(2);
		expect(count("no-description")).toBe(1);
		expect(count("hidden")).toBe(1);
		expect(summary.hidden).toBe(1);
		expect(summary.score).toBeGreaterThan(0);
		expect(summary.history).toHaveLength(1);
		expect(summary.findings[0]!.severity).toBe("high");

		const row = h.ctx.collection("audit").data.get("posts:p1") as AuditRow;
		expect(row).toMatchObject({ collection: "posts", entryId: "p1", title: "Post number 1", url: "https://acme.test/posts/post-1", searchTitle: "Shared title", hasSeoTitle: true, hasSeoDescription: true, noIndex: false });
		expect(row.issues).toContain("image");
		expect(row.high + row.medium + row.low).toBe(row.issues.length);
	});
});

describe("single entries", () => {
	it("refreshes a row on save and removes it on unpublish and delete", async () => {
		const h = site();
		await scanAll(h);
		const before = (h.ctx.collection("audit").data.get("posts:p1") as AuditRow).searchTitle;
		expect(before).toBe("Shared title");
		h.ctx.items.posts![0]!.seo = seo("A new title", "A description nobody else has.");
		await h.built.hooks.save({ collection: "posts", content: { id: "p1" } }, h.ctx);
		expect((h.ctx.collection("audit").data.get("posts:p1") as AuditRow).searchTitle).toBe("A new title");
		// The overview catches up without a new scan.
		const page = await h.page("/");
		expect(textOf(page)).not.toContain("Search title used by more than one entry");

		h.ctx.items.posts![1]!.status = "draft";
		await h.built.hooks.unpublish({ collection: "posts", content: { id: "p2" } }, h.ctx);
		expect(h.ctx.collection("audit").data.has("posts:p2")).toBe(false);

		await h.built.hooks.remove({ collection: "posts", id: "p3" }, h.ctx);
		expect(h.ctx.collection("audit").data.has("posts:p3")).toBe(false);

		// A newly published entry gets a row straight away.
		h.ctx.items.pages!.push({ id: "new", slug: "new", data: { title: "Brand new" } });
		await h.built.hooks.publish({ collection: "pages", content: { id: "new" } }, h.ctx);
		expect(h.ctx.collection("audit").data.has("pages:new")).toBe(true);
	});
});

describe("overview", () => {
	it("offers a scan before the first one", async () => {
		const h = site();
		for (const path of ["/", "/content"]) {
			const page = await h.page(path);
			valid(page);
			expect(textOf(page)).toContain("The site has not been scanned yet");
			expect(textOf(page)).toContain("Scan the site");
		}
		const widget = await h.page("widget:health");
		valid(widget);
		expect(textOf(widget)).toContain("Not scanned yet");
		expect(h.built.admin.widgets).toEqual([{ id: "health", title: "SEO health", size: "half" }]);
	});

	it("shows the score, counts and findings after a scan", async () => {
		const h = site();
		await scanAll(h);
		const page = await h.page("/");
		valid(page);
		const text = textOf(page);
		expect(text).toContain("Entries scanned");
		expect(text).toContain("Search title used by more than one entry");
		expect(text).toContain("Scan now");
		expect(text).not.toContain('"chart"');
		// A single tab shows without a tab bar.
		expect(text).not.toContain('"tab"');

		const widget = await h.page("widget:health");
		valid(widget);
		expect(textOf(widget)).toContain("Need fixing");
		expect((widget.blocks.find((block) => block.type === "table") as { rows: unknown[] }).rows).toHaveLength(3);
	});

	it("lists the entries behind each finding, with links to edit them", async () => {
		const h = site();
		await scanAll(h);
		const page = await h.page("/");
		valid(page);
		const accordions = page.blocks.filter((block) => block.type === "accordion") as Array<{ label: string; blocks: Array<Record<string, any>> }>;
		const titles = accordions.find((block) => block.label.includes("Search title used by more than one entry"))!;
		expect(titles.label).toBe("Fix: Search title used by more than one entry (2 entries)");
		// What to do, then the entries.
		expect(titles.blocks[0]).toMatchObject({ type: "context" });
		const rows = titles.blocks.find((block) => block.type === "table")!.rows as Array<Record<string, any>>;
		expect(rows.map((row) => row.edit.target.id).sort()).toEqual(["p1", "p2"]);
		expect(rows[0]!.edit.target).toMatchObject({ kind: "content", collection: "posts" });
		expect(rows[0]).toMatchObject({ collection: "Posts", detail: "Shared title" });
		// A finding with more entries than fit offers the whole list on the Content tab.
		const thin = accordions.find((block) => block.label.includes("Thin content"))!;
		expect(thin.blocks.find((block) => block.type === "table")!.rows).toHaveLength(10);
		const button = thin.blocks.find((block) => block.type === "actions")!.elements[0];
		expect(button).toMatchObject({ action_id: "audit:show", value: "thin" });
		expect(button.label).toMatch(/^Show all \d+$/);
		const shown = await h.press("/", "audit:show", "thin");
		valid(shown);
		expect(await h.ctx.kv.get("audit:view")).toMatchObject({ collection: "all", show: "thin" });
		expect(table(shown).rows.length).toBeGreaterThan(10);
		expect(table(shown).rows.every((row) => String(row.issues).includes("Thin"))).toBe(true);
		// Filtering and paging there stay on the Content tab, although the host still has the Overview's address.
		expect(table(await h.submit("/", "audit:filter", { collection: "all", show: "thin" }))).toBeDefined();
		expect(textOf(await h.press("/", "audit:entries", { cursor: "25" }))).toContain("Thin content");
				// Unknown findings change nothing.
		await h.press("/", "audit:show", "nonsense");
		expect(await h.ctx.kv.get("audit:view")).toMatchObject({ show: "thin" });
	});

	it("asks for a new scan where an older summary has no entry lists", async () => {
		const h = site();
		await scanAll(h);
		const summary = (await auditSummary(h.ctx))!;
		await h.ctx.kv.set("audit:summary", { ...summary, findings: summary.findings.map(({ entries: _, ...finding }) => finding) });
		const page = await h.page("/");
		valid(page);
		const accordion = page.blocks.find((block) => block.type === "accordion") as { blocks: Array<Record<string, any>> };
		expect(accordion.blocks.some((block) => block.type === "table")).toBe(false);
		expect(accordion.blocks.find((block) => block.type === "actions")!.elements[0].label).toBe("Show the entries");
	});

	it("links the dashboard widget to the entries to fix first", async () => {
		const h = site();
		await scanAll(h);
		const widget = await h.page("widget:health");
		valid(widget);
		const rows = (widget.blocks.find((block) => block.type === "table") as { rows: Array<Record<string, any>> }).rows;
		expect(rows[0]!.edit).toMatchObject({ type: "link", label: "Edit", target: { kind: "content" } });
		expect(rows[0]!.finding).toBe("Search title used by more than one entry");
		expect(new Set(rows.map((row) => row.edit.target.id)).size).toBe(rows.length);
	});

	it("leaves an entry out of the audit and puts it back", async () => {
		const h = site();
		await scanAll(h);
		const page = await h.page("/");
		const before = (await auditSummary(h.ctx))!;
		const accordion = page.blocks.find((block) => block.type === "accordion" && String((block as { label: string }).label).includes("No description")) as { blocks: Array<Record<string, any>> };
		const row = accordion.blocks.find((block) => block.type === "table")!.rows[0];
		expect(row.out).toMatchObject({ type: "button", label: "Leave out", action_id: "audit:out", value: "posts:p5" });
		const left = await h.press("/", "audit:out", "posts:p5");
		valid(left);
		expect(left.toast).toMatchObject({ type: "success" });
		const after = (await auditSummary(h.ctx))!;
		expect(after.entries).toBe(before.entries - 1);
		expect(after.out).toBe(1);
		expect(after.findings.find((finding) => finding.id === "no-description")).toBeUndefined();
		expect(textOf(left)).toContain("1 entry left out of the audit.");
		// The Content tab lists it only under its own filter, where it can be put back.
		const shown = await h.press("/", "audit:show", "out");
		expect(table(shown).rows.map((row) => row.edit.target.id)).toEqual(["p5"]);
		expect(table(shown).rows[0]!.out).toMatchObject({ label: "Put back", action_id: "audit:in", value: ["posts:p5", "/content"] });
		const all = await h.submit("/content", "audit:filter", { collection: "all", show: "all" });
		expect(table(all).rows.some((row) => row.edit.target.id === "p5")).toBe(false);
		// Pressed on the Content tab while the host still has the Overview's address: the Content tab comes back.
		const back = await h.press("/", "audit:in", ["posts:p5", "/content"]);
		expect(textOf(back)).toContain("Left out of the audit");
		expect((await auditSummary(h.ctx))!.entries).toBe(before.entries);
		expect((await auditSummary(h.ctx))!.out).toBe(0);
		// Nonsense values change nothing.
		await h.press("/", "audit:out", "nonsense");
		expect(await h.ctx.kv.get("audit:out")).toEqual([]);
	});

	it("audits only the chosen collections, and puts the rest back when the choice is cleared", async () => {
		const h = site();
		await scanAll(h);
		const before = (await auditSummary(h.ctx))!;
		valid(await h.page("/settings"));
		const saved = await h.submit("/settings", "audit:settings", { collections: ["pages"] });
		expect(saved.toast).toMatchObject({ type: "success" });
		const scoped = (await auditSummary(h.ctx))!;
		expect(scoped.entries).toBe(2);
		expect(scoped.findings.some((finding) => finding.id === "duplicate-titles")).toBe(false);
		const listed = await h.submit("/content", "audit:filter", { collection: "all", show: "all" });
		expect(new Set(table(listed).rows.map((row) => row.edit.target.collection))).toEqual(new Set(["pages"]));
		// Nothing was rescanned or deleted: clearing the choice brings the full audit back at once.
		await h.submit("/settings", "audit:settings", { collections: [] });
		expect((await auditSummary(h.ctx))!.entries).toBe(before.entries);
	});

	it("counts entries hidden from search engines only as hidden", async () => {
		const h = site();
		await scanAll(h);
		const filtered = await h.submit("/content", "audit:filter", { collection: "all", show: "thin" });
		expect(table(filtered).rows.some((row) => row.edit.target.id === "p4")).toBe(false);
		const hidden = await h.submit("/content", "audit:filter", { collection: "all", show: "hidden" });
		expect(table(hidden).rows.map((row) => row.edit.target.id)).toEqual(["p4"]);
	});

	it("takes an entry off its finding once it is fixed and saved", async () => {
		const h = site();
		await scanAll(h);
		expect((await auditSummary(h.ctx))!.findings.find((finding) => finding.id === "no-description")!.entries!.map((entry) => entry.entryId)).toContain("p5");
		const item = h.ctx.items.posts!.find((candidate) => candidate.id === "p5")!;
		item.data.excerpt = "Now it has a summary.";
		await h.built.hooks.save({ collection: "posts", content: { id: "p5" } }, h.ctx);
		const page = await h.page("/");
		expect(textOf(page)).not.toContain("Fix: No description");
	});

	it("draws the trend once there are two scores", async () => {
		const h = site();
		await scanAll(h);
		const summary = (await auditSummary(h.ctx)) as AuditSummary;
		await h.ctx.kv.set("audit:summary", { ...summary, history: [{ date: "2026-11-01", score: 50 }, ...summary.history] });
		const page = await h.page("/");
		valid(page);
		expect(textOf(page)).toContain('"chart"');
	});

	it("warns when the site is in staging mode", async () => {
		const h = site({ core: { staging: true } });
		const page = await h.page("/");
		valid(page);
		expect(textOf(page)).toContain("staging mode");
		expect(textOf(await site().page("/"))).not.toContain("staging mode");
	});
});

describe("entries table", () => {

	it("links each entry to its editor, worst score first, and pages through the list", async () => {
		const h = site();
		await scanAll(h);
		const page = await h.page("/content");
		valid(page);
		const first = table(page);
		expect(first.rows).toHaveLength(25);
		expect(first.next_cursor).toBe("25");
		expect(first.rows[0]!.edit).toMatchObject({ type: "link", target: { kind: "content", collection: "posts" } });
		const scores = first.rows.map((row) => row.score as number);
		expect(scores).toEqual([...scores].sort((a, b) => a - b));

		const more = await h.press("/content", "audit:entries", { cursor: "25", sort: null });
		valid(more);
		expect(table(more).rows).toHaveLength(50);
	});

	it("keeps the chosen filters and sort order", async () => {
		const h = site();
		await scanAll(h);
		const pages = await h.submit("/content", "audit:filter", { collection: "pages", show: "all" });
		valid(pages);
		expect(table(pages).rows.map((row) => row.entry).sort()).toEqual(["About us", "Home"]);
		expect(await h.ctx.kv.get("audit:view")).toMatchObject({ collection: "pages", show: "all" });
		// A fresh page load still has the filter.
		expect(table(await h.page("/content")).rows).toHaveLength(2);

		const duplicates = await h.submit("/content", "audit:filter", { collection: "all", show: "duplicate-titles" });
		expect(table(duplicates).rows.map((row) => row.edit.target.id).sort()).toEqual(["p1", "p2"]);
		const sameDescription = await h.submit("/content", "audit:filter", { collection: "all", show: "duplicate-descriptions" });
		expect(table(sameDescription).rows.map((row) => row.edit.target.id)).toContain("p3");
		const missing = await h.submit("/content", "audit:filter", { collection: "posts", show: "no-description" });
		expect(table(missing).rows.map((row) => row.edit.target.id)).toEqual(["p5"]);
		const untitled = await h.submit("/content", "audit:filter", { collection: "pages", show: "notitle" });
		expect(table(untitled).rows).toHaveLength(2);
		const fix = await h.submit("/content", "audit:filter", { collection: "all", show: "fix" });
		valid(fix);
		expect(table(fix).rows.map((row) => row.edit.target.id)).toContain("p5");

		await h.submit("/content", "audit:filter", { collection: "all", show: "all" });
		const sorted = await h.press("/content", "audit:entries", { sort: { key: "score", dir: "desc" } });
		const scores = table(sorted).rows.map((row) => row.score as number);
		expect(scores).toEqual([...scores].sort((a, b) => b - a));
		expect(await h.ctx.kv.get("audit:view")).toMatchObject({ sort: "desc" });
		expect(table(await h.page("/content")).rows[0]!.score).toBe(scores[0]);
	});
});
