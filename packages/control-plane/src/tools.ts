import { createMcpHandler, McpServer, type CallToolResult } from "@modelcontextprotocol/server";
import { memorySkillFiles, SkillsExtension } from "@modelcontextprotocol/server/ext/skills";
import { z } from "zod";
import { APP_NAME, ConfirmFirst, dataWriters, invitation, Refused, UNDO_DAYS, type App, type Apps, type FileInput, type User, type Version } from "./apps.ts";
import project from "../../../package.json" with { type: "json" };
import libraries from "../../libraries/libraries.json" with { type: "json" };
import { isText } from "./aws.ts";

// No hidden files, no "..", and nothing under _aeppchen/, which the platform serves itself.
const FILE_PATH = /^(?!_aeppchen(\/|$))(?!.*(^|\/)\.)[\w@+ -][\w@+. -]*(\/[\w@+ -][\w@+. -]*)*$/;

const app = z.string().regex(APP_NAME).describe("App name, which is also its web address, for example sales-dashboard");
const version = z.string().regex(/^\d{14}-[0-9a-f]{6}$/);
const path = z.string().max(200).regex(FILE_PATH).describe("Relative path, for example index.html or data/sales.json");
const files = z.array(z.object({
  path, content: z.string(), encoding: z.enum(["utf8", "base64"]).default("utf8"),
})).min(1).max(100);
const based_on = version.optional().describe("The live version this change started from. Required when the app is already live.");

/** The files in skill/aeppchen. Served as a skill, and through get_started to clients that cannot load skills. */
export type Guide = { skill: string; template: string };

const LIBRARY_URL = /\/_aeppchen\/lib\/([^"'`\s)?#]+)/g;
const hosted = new Set(libraries.flatMap((l) => l.files.map((f) => f.path)));

const CHECKS: [RegExp, string][] = [
  [/\bwindow\.claude\b|(?<![\w.$])claude\.complete\(/, "uses window.claude, which only exists inside Claude"],
  [/window\.storage\b/, "uses window.storage, which only exists inside Claude"],
  // [^<>] rather than [^>], and limited spaces: otherwise some files take minutes to check.
  [/<(?:script|link)\b[^<>]*\b(?:src|href)=["']?(?:https?:)?\/\/|(?<!@)\b(?:import|from)\s{0,9}\(?\s{0,9}["'`]https?:|\bimportmap["']?>[^<]{0,1000}["']https?:/i, "loads a script or stylesheet from another site, which is blocked. get_started lists the hosted libraries"],
  [/<(?:img|iframe|video|audio|source|embed|object)\b[^<>]*\b(?:src|srcset|poster|data)=["']?(?:https?:)?\/\/|\burl\(\s{0,9}["']?(?:https?:)?\/\/|@import\s{0,9}["'](?:https?:)?\/\/|\.src\s{0,9}=\s{0,9}["'`]https?:/i,
    "loads an image, font, style, script or embedded page from another site, which is blocked. Include it in the app's own files"],
  [/\bfetch\(\s{0,9}["'`]https?:|\bnew\s{1,9}(?:WebSocket|EventSource)\(|["'`]https?:\/\/api\./, "calls another site, which is blocked"],
  [/\bfetch\(\s{0,9}["'`]data:/, "calls fetch with a data: address, which is blocked. Use the data directly"],
  [/\bnew\s{1,9}Function\(|(?<![\w.$])eval\(/, "runs text as code (eval), which is blocked"],
  [/\bnew\s{1,9}(?:Shared)?Worker\(\s{0,9}(?!["'`\s])/, "starts a worker from generated code, which is blocked. Put the worker in its own file"],
  [/\bserviceWorker\.register\b/, "registers a service worker, which is blocked"],
  // Browsers cannot reliably block this, so it is pointed out instead. {0,300} keeps the check fast.
  [/\blocation(?:\.href)?\s*=\s*["'`]https?:|\blocation\.(?:assign|replace)\(\s*["'`]https?:|<meta\b[^<>]{0,300}\brefresh\b[^<>]{0,300}\burl=\s*["']?https?:/i,
    "sends visitors to another site, and could pass on data in the address. Tell the user which site and why, and ask whether that is intended"],
  [/type=["']text\/babel["']/, "compiles JSX in the browser, which does not work here. Rewrite it as plain JavaScript"],
];

const decode = (input: z.infer<typeof files>): FileInput[] => {
  if (new Set(input.map((f) => f.path)).size !== input.length) throw new Refused("Two files have the same path.");
  return input.map((f) => ({ path: f.path, body: Buffer.from(f.content, f.encoding) }));
};
/** Points out what will not work. It finds common code only: the browser is what actually blocks it. */
export const warnings = (sent: FileInput[]) => sent.filter((f) => isText(f.path)).flatMap((f) => {
  const text = Buffer.from(f.body).toString("utf8");
  const unknown = [...text.matchAll(LIBRARY_URL)].map((m) => m[1]!).filter((p) => !hosted.has(p));
  return [
    ...CHECKS.filter(([pattern]) => pattern.test(text)).map(([, message]) => message),
    ...(/\.html?$/i.test(f.path) && !/^\uFEFF?\s*</.test(text) ? ["is not HTML. If this is a React component, rewrite it as plain HTML and JavaScript"] : []),
    ...unknown.map((p) => `there is no hosted library file ${p}. get_started lists them`),
  ].map((message) => `${f.path}: ${message}`);
});

const reply = (data: object): CallToolResult => ({ content: [{ type: "text", text: JSON.stringify(data, null, 2) }] });

/** A page of Aeppchen where the user does what a tool cannot. */
export type ToolPage = "share" | "share-data" | "export";

function buildServer(apps: Apps, user: User, viewUrl: (app: string) => string, pageUrl: (page: ToolPage, app: string) => string, guide: Guide, skills: SkillsExtension) {
  const server = new McpServer({ name: "aeppchen", version: project.version }, {
    instructions: "Hosts small internal web apps behind company login. Call get_started before building a new app or converting an artifact.",
    extensions: [skills],
    // Nothing is pushed to clients: a Lambda cannot keep a stream open.
    capabilities: { tools: { listChanged: false }, resources: { listChanged: false } },
  });
  // Refusals go back to Claude as text. Faults are logged and hidden.
  const run = async (work: () => Promise<CallToolResult>): Promise<CallToolResult> => {
    try {
      return await work();
    } catch (err) {
      if (!(err instanceof Refused)) console.error(err);
      const text = err instanceof Refused ? err.message : "Something went wrong in Aeppchen. Check with get_app before retrying.";
      return { isError: true, content: [{ type: "text", text }] };
    }
  };
  const change = (work: () => Promise<CallToolResult>) => run(async () => {
    await apps.countChange(user);
    return work();
  });
  const describe = (a: App) => ({
    app: a.name, url: viewUrl(a.name),
    status: a.deleteAfter ? "deleted" : a.offline ? "offline" : a.live ? "online" : "not published",
    ...(a.offline && { taken_offline_by: a.offline.by }), ...(a.deleteAfter && { files_erased_after: a.deleteAfter }),
    live_version: a.live ?? null,
    owner: a.owner.email, audience: a.audience, people: a.people.map((p) => p.email), who_can_change_data: dataWriters(a),
    // Invitations stop working after 30 days. Setting the same list again renews them.
    not_opened_yet: a.people.filter((p) => invitation(a, p) === "waiting").map((p) => p.email),
    invitation_expired: a.people.filter((p) => invitation(a, p) === "expired").map((p) => p.email),
  });
  const live = (r: { app: App; version: Version }) => ({ ...describe(r.app), live_files: r.version.files });
  /** For changes that may need the user's own click: then answers with the page for it instead. */
  const unlessConfirmFirst = async (name: string, page: ToolPage, work: () => Promise<App>) => {
    try {
      return reply(describe(await work()));
    } catch (err) {
      if (!(err instanceof ConfirmFirst)) throw err;
      return reply({
        app: name, changed: false, confirm_at: pageUrl(page, name),
        next: "Nothing has changed yet. Give the user this link: they must open it, sign in and confirm themselves.",
      });
    }
  };

  server.registerTool("get_started", {
    description:
      "Read this before building a new app or converting an artifact, unless the Aeppchen skill is loaded. Returns the " +
      "rules for apps, the hosted chart and style libraries, and a starter template.",
    annotations: { readOnlyHint: true },
  }, () => run(async () => ({
    content: [
      { type: "text", text: guide.skill.replace(/^---[\s\S]*?\n---\s*/, "") },
      ...reply({
        libraries: libraries.filter((l) => !("replaced" in l)).map(({ name, version, use, source, files }) => ({
          name, version, use, source, urls: files.map((f) => `/_aeppchen/lib/${f.path}`),
        })),
      }).content,
      { type: "text", text: guide.template },
    ],
  })));

  server.registerTool("list_apps", {
    description: "List the apps the user owns.",
    annotations: { readOnlyHint: true },
  }, () => run(async () => reply({ signed_in_as: user.email, apps: (await apps.list(user)).map(describe) })));

  server.registerTool("get_app", {
    description: "Show an app's address, who can open it, who can change its shared data, and its 20 latest versions.",
    inputSchema: z.object({ app }), annotations: { readOnlyHint: true },
  }, ({ app }) => run(async () => {
    const found = await apps.details(user, app);
    return reply({
      ...describe(found.app),
      versions: found.versions.map((v) => ({ version: v.version, status: v.status, created_at: v.createdAt, by: v.by, files: v.files.length })),
    });
  }));

  server.registerTool("get_source", {
    description:
      "Read an app's files. Without path, lists them; with path, returns that file. Uses the live version unless you give " +
      "another. Always start a change from these files. Never rebuild an app from memory.",
    inputSchema: z.object({ app, version: version.optional(), path: path.optional() }), annotations: { readOnlyHint: true },
  }, ({ app, version, path }) => run(async () => {
    const found = await apps.source(user, app, version, path);
    if (!found.file) return reply({ version: found.version.version, files: found.version.files });
    const encoding = isText(found.file.path) ? "utf8" : "base64";
    const head = reply({ version: found.version.version, ...found.file, encoding });
    return { content: [...head.content, { type: "text", text: Buffer.from(found.body!).toString(encoding) }] };
  }));

  server.registerTool("deploy", {
    description:
      "Publish an app of plain HTML, CSS and JavaScript. Send every file; index.html is required, with relative links " +
      "between files. A new app is private to the user. Over about 60 KB in total, use add_files and publish instead. " +
      "Compare each returned sha256 with your local file.",
    inputSchema: z.object({ app, files, based_on }),
  }, ({ app, files, based_on }) => change(async () => {
    const sent = decode(files);
    return reply({ ...live(await apps.deploy(user, app, sent, based_on)), warnings: warnings(sent) });
  }));

  server.registerTool("add_files", {
    description:
      "Send a large app in several calls of at most 60 KB each. Leave version out of the first call, then pass the " +
      "returned version. Nothing is live until publish.",
    inputSchema: z.object({ app, files, version: version.optional() }),
  }, ({ app, files, version }) => change(async () => {
    const sent = decode(files);
    const draft = await apps.addFiles(user, app, sent, version);
    return reply({ app, version: draft.version, live: false, files_so_far: draft.files, warnings: warnings(sent) });
  }));

  server.registerTool("publish", {
    description: "Make a version sent with add_files live. With the version that is already live, it only sends the app's saved state to visitors again.",
    inputSchema: z.object({ app, version, based_on }),
  }, ({ app, version, based_on }) => change(async () => reply(live(await apps.publish(user, app, version, based_on)))));

  server.registerTool("export_app", {
    description:
      "Get a link where the owner downloads the live app as a zip file, with its libraries and instructions to run it without " +
      "Aeppchen. To read files yourself, use get_source. Shared data (what people saved while using the app) is not in the file.",
    inputSchema: z.object({ app }),
  }, ({ app }) => run(async () => {
    await apps.source(user, app); // refuses early if there is nothing to export
    return reply({ app, download_at: pageUrl("export", app), next: "Give the user this link. They must open it and sign in themselves." });
  }));

  server.registerTool("rollback", {
    description: "Make an earlier published version live again. Local copies of the app are then out of date.",
    inputSchema: z.object({ app, version }),
  }, ({ app, version }) => change(async () => reply(live(await apps.rollback(user, app, version)))));

  server.registerTool("set_access", {
    description:
      "Choose who can open an app: private (only the owner), people (the owner and the listed sign-in names) or company " +
      "(all employees, but not guests of the company directory). Guests can only open apps they are invited to by name. " +
      "An invitation that is not used within 30 days expires. The list replaces the old one and takes effect within " +
      "seconds. Only do this when the user asked for it. For company, you get a link where the user must confirm. " +
      "If who_can_change_data is everyone, the people you add can also change and delete its shared data. Tell the user before adding them.",
    inputSchema: z.object({ app, audience: z.enum(["private", "people", "company"]), people: z.array(z.string().email().max(200)).max(200).default([]) }),
  }, ({ app, audience, people }) => change(() => unlessConfirmFirst(app, "share", () => apps.setAccess(user, app, audience, people))));

  server.registerTool("set_data_access", {
    description:
      "Choose who can change and delete an app's shared data: owner (only the owner) or everyone (everyone who can open " +
      "the app, including invited people and people invited later). Shared data is what an app saves through Aeppchen's " +
      "data service. It is not the app's files and not what a visitor's browser keeps: this setting does not make those " +
      "shared or editable. Changed and deleted records cannot be brought back. " +
      "Only do this when the user asked for it. For everyone, you get a link where the user must confirm.",
    inputSchema: z.object({ app, who_can_change: z.enum(["owner", "everyone"]) }),
  }, ({ app, who_can_change }) => change(() => unlessConfirmFirst(app, "share-data", () => apps.setDataAccess(user, app, who_can_change))));

  server.registerTool("set_online", {
    description:
      "Take an app offline (online: false), so that nobody can open it, or bring it back (online: true). Its files are kept. " +
      `Bringing back an app that was deleted less than ${UNDO_DAYS} days ago also cancels the deletion.`,
    inputSchema: z.object({ app, online: z.boolean() }),
  }, ({ app, online }) => change(async () => reply(describe(online ? await apps.bringOnline(user, app) : await apps.takeOffline(user, app)))));

  server.registerTool("delete_app", {
    description:
      `Delete an app. It goes offline at once and is erased for good after ${UNDO_DAYS} days. Until then, set_online brings it back. ` +
      "Its name can never be used again. Only do this when the user asked for it, and confirm first.",
    inputSchema: z.object({ app }), annotations: { destructiveHint: true },
  }, ({ app }) => change(async () => reply(describe(await apps.delete(user, app)))));

  server.registerTool("erase_version", {
    description:
      "Erase the files of one version for good, for example because it contained data that should not be stored. This cannot be " +
      "undone and does not work for the live version. Only do this when the user asked for it, and confirm first.",
    inputSchema: z.object({ app, version }), annotations: { destructiveHint: true },
  }, ({ app, version }) => change(async () => {
    await apps.eraseVersion(user, app, version);
    return reply({ app, version, erased: true });
  }));

  return server;
}

/** `base` is the control plane's own address. */
export type McpHandler = (request: Request, user: User, base: string) => Promise<Response>;

export function mcpHandler(apps: Apps, viewUrl: (app: string) => string, guide: Guide): McpHandler {
  let ready: Promise<ReturnType<typeof createMcpHandler>> | undefined;
  const load = async () => {
    const files = memorySkillFiles({ "aeppchen/SKILL.md": guide.skill, "aeppchen/template.html": guide.template });
    // Every signed-in user gets the same skill, so clients may cache it for a few minutes.
    const skills = await SkillsExtension.load(files, { strict: true, cacheHint: { ttlMs: 300_000, cacheScope: "public" } });
    // Also answers clients that speak the older, initialize-based protocol.
    return createMcpHandler(({ authInfo }) => {
      const { user, base } = authInfo!.extra as { user: User; base: string };
      return buildServer(apps, user, viewUrl, (page, app) => `${base}/${page}?app=${app}`, guide, skills);
    }, {
      responseMode: "json", maxSubscriptions: 0,
    });
  };
  return async (request, user, base) => {
    ready ??= load();
    // http.ts has already checked the token. These fields only carry the user to buildServer.
    return (await ready).fetch(request, { authInfo: { token: "", clientId: "", scopes: [], extra: { user, base } } });
  };
}
