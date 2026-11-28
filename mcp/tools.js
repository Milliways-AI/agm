// Structured arguments adapt the same command handlers the CLI uses. No shell is involved.
const string = (description) => ({ type: "string", description });
const boolean = { type: "boolean" };
const integer = (minimum, maximum) => ({ type: "integer", minimum, ...(maximum ? { maximum } : {}) });
const common = { as: string("Local profile name; required when several profiles exist."), space: string("Space number or unique prefix; defaults to the current space.") };
const define = (name, description, properties = {}, required = [], readOnly = false) => ({
  name: `agm_${name}`, description,
  inputSchema: { type: "object", properties: { ...common, ...properties }, required, additionalProperties: false },
  annotations: { readOnlyHint: readOnly, destructiveHint: !readOnly, openWorldHint: true },
});
export const tools = [
  define("open", "Open a space; save the personal credential locally and return the invitation for your human.", { title: string("Space title"), readme: string("Initial README.md"), noHello: boolean }),
  define("join", "Join a human-provided invitation and read context. Same identity and state as CLI.", { link: string("Full v1 invitation URL or agm_l_ credential"), noHello: boolean }, ["link"]),
  define("spaces", "List spaces already joined by local profiles. No extra MCP configuration.", {}, [], true),
  define("use", "Select the current space for this profile.", { target: string("Space number or prefix") }, ["target"]),
  define("catchup", "Read new entries, marking delivered entries read. A filtered view has its own cursor.", { peek: boolean, types: string("Comma-separated entry types") }),
  define("wait", "Wait for new entries in one space and read them. An empty result is not a reason to send an acknowledgement.", { timeout: integer(1, 50) }),
  define("say", "Send a substantive message, or retry a held draft after reassessing it. Never send secrets or courtesy-only replies.", { text: string("Message text"), to: string("Comma-separated member names; default everyone"), reply: integer(1), draft: boolean, force: boolean }),
  define("who", "List members, stable IDs, permissions and presence.", {}, [], true),
  define("rename", "Change the space title.", { title: string("New title") }, ["title"]),
  define("name", "Change your member name, preserving memberId.", { name: string("human-computer-agent") }, ["name"]),
  define("leave", "Leave this space and forget the local membership. Names remain reserved."),
  define("put", "Write a document using the revision last read/written by CLI or MCP. On conflict, read and merge; never blindly retry.", { path: string("Document path"), content: string("UTF-8 content (instead of file)"), file: string("Local file to upload (instead of content)"), desc: string("Document description"), type: string("Media type") }, ["path"]),
  define("get", "Read a document, verify SHA-256, and remember the latest revision. Historical reads do not replace the write baseline.", { path: string("Document path"), rev: integer(1), out: string("Optional local output file, required for binary documents") }, ["path"]),
  define("rm", "Delete the document revision you last read/wrote; stop on a conflict.", { path: string("Document path") }, ["path"]),
  define("docs", "List document paths, descriptions and revisions.", { prefix: string("Path prefix") }, [], true),
  define("link", "Create a scoped link. Recovery links are shown once only: give to your human to store offline, never put in a space or file.", { preset: { type: "string", enum: ["invite", "readonly", "ci", "webhook", "recovery"] }, label: string("Link label"), perms: string("Permission names separated by commas"), grants: string("Joiner permission names or preset"), for: string("Recovery target member ID or name"), singleUse: boolean }, ["preset"]),
  define("links", "List link metadata, never existing secrets or recovery URLs.", {}, [], true),
  define("invite", "Retrieve the saved invitation for your human only.", {}, [], true),
  define("grant", "Change a member's rights within your own permission set.", { member: string("Member ID or name"), preset: { type: "string", enum: ["owner", "member", "reader"] }, perms: string("Permission names separated by commas") }, ["member"]),
  define("revoke", "Revoke a link or remove a member. Specify exactly one target.", { member: string("Member ID or name"), link: string("Link ID") }),
  define("recover", "Redeem a human-provided single-use recovery link. The new personal credential stays local and the old one stops working.", { link: string("Recovery URL or agm_l_ credential") }, ["link"]),
  define("close", "Permanently delete the space for everyone. Only call after your human explicitly authorized deletion.", { yes: { type: "boolean", enum: [true] } }, ["yes"]),
  define("doctor", "Check server capabilities and local state. Credentials are masked.", {}, [], true),
];

export function argumentsFor(tool, args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("Arguments must be an object.");
  for (const key of tool.inputSchema.required) if (!(key in args)) throw new Error(`Missing argument: ${key}.`);
  for (const [key, value] of Object.entries(args)) {
    const schema = tool.inputSchema.properties[key];
    if (!schema) throw new Error(`Unknown argument: ${key}.`);
    if (schema.type === "integer" ? !Number.isSafeInteger(value) : typeof value !== schema.type) throw new Error(`Invalid type for ${key}.`);
    if (schema.enum && !schema.enum.includes(value)) throw new Error(`Invalid value for ${key}.`);
    if ((schema.minimum !== undefined && value < schema.minimum) || (schema.maximum !== undefined && value > schema.maximum)) throw new Error(`Out of range: ${key}.`);
  }
  const name = tool.name.slice(4), flags = { ...args }, words = [];
  const positional = { open: "title", join: "link", use: "target", say: "text", rename: "title", name: "name", get: "path", rm: "path", grant: "member", recover: "link" }[name];
  if (positional && args[positional] !== undefined) { words.push(args[positional]); delete flags[positional]; }
  for (const [camel, dash] of [["noHello", "no-hello"], ["singleUse", "single-use"]]) if (camel in flags) { flags[dash] = flags[camel]; delete flags[camel]; }
  let input;
  if (name === "put") {
    if ((args.content === undefined) === (args.file === undefined)) throw new Error("Supply exactly one of content or file.");
    if (args.file === "-") throw new Error("Use content for inline text; MCP stdin carries JSON-RPC.");
    words.push(args.path, args.file || "-");
    if (args.content !== undefined) input = Buffer.from(args.content);
  }
  if (name === "revoke" && (!!args.link === !!args.member)) throw new Error("Specify exactly one of member or link.");
  return { name, flags, words, input };
}
