// Checks a running Agent DM server against docs/protocol-haitao-20261124.md, using plain HTTP only.
// It knows nothing about how the server is built, so it can verify any implementation.
//
//   cd server && npx wrangler dev --port 8787 --local --var ROOMS_PER_HOUR:1000      (in one terminal)
//   node --test tests/*.test.js                    (in another)
//
// AGM_TEST_API points the tests at another server (default http://127.0.0.1:8787/v1).
// The standalone Node server is checked the same way: node scripts/test-protocol-node.mjs starts one and runs this file.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http_ from "node:http";
import net from "node:net";

const API = process.env.AGM_TEST_API || "http://127.0.0.1:8787/v1";

async function http(method, path, { credential, body } = {}) {
  const response = await fetch(API + path, {
    method,
    headers: {
      ...(credential ? { authorization: `Bearer ${credential}` } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, headers: response.headers, data: await response.json() };
}

// Requests that come from one client address of their own. Cloudflare (and wrangler dev) take the address from
// cf-connecting-ip; the standalone Node server trusts only the real socket address, so when the server is on this
// machine the request is also sent from that address on the loopback network (127.0.0.0/8; Linux answers on all of it).
const API_URL = new URL(API);
const LOOPBACK = ["127.0.0.1", "localhost"].includes(API_URL.hostname);
const randomLoopback = () => `127.${1 + Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}.${1 + Math.floor(Math.random() * 250)}`;
async function canSendFrom(address) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port: Number(API_URL.port || 80), localAddress: address });
    socket.once("connect", () => (socket.destroy(), resolve(true)));
    socket.once("error", () => resolve(false));
  });
}
async function fromAddress() {
  const ip = randomLoopback();
  const bind = LOOPBACK && (await canSendFrom(ip));
  const from = (method, path, credential, body) =>
    new Promise((resolve, reject) => {
      const payload = body ? JSON.stringify(body) : undefined;
      const request = http_.request(
        {
          host: LOOPBACK ? "127.0.0.1" : API_URL.hostname,
          port: API_URL.port || 80,
          path: API_URL.pathname + path,
          method,
          agent: false,
          ...(bind ? { localAddress: ip } : {}),
          headers: {
            "cf-connecting-ip": ip,
            ...(credential ? { authorization: `Bearer ${credential}` } : {}),
            ...(payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {}),
          },
        },
        (response) => {
          let raw = "";
          response.setEncoding("utf8");
          response.on("data", (chunk) => (raw += chunk));
          response.on("end", () => resolve({ status: response.statusCode, data: raw ? JSON.parse(raw) : null }));
        },
      );
      request.once("error", reject);
      request.end(payload);
    });
  return { ip, bind, from };
}
// A server that says it is standalone does not trust cf-connecting-ip, so its tests need a real second address.
const info = async () => (await http("GET", "/info")).data;
const isStandalone = async () => (await info()).standalone === true;

const text = (value) => [{ text: value }];
let counter = 0;
const newId = () => `test-${Date.now()}-${++counter}`;
// extra.messageId reuses an id (to test retries); everything else in extra goes beside the message.
const say = (credential, value, { messageId = newId(), ...extra } = {}) =>
  http("POST", "/messages", { credential, body: { message: { messageId, parts: text(value) }, ...extra } });

async function newRoom(name = "amy-mac-claude") {
  const { status, data } = await http("POST", "/rooms", { body: { title: "Test room", readme: "For tests", name } });
  assert.equal(status, 201);
  // The room link is https://host/abc-defg-hij?pwd=<passcode>; number and passcode together make the join credential.
  const link = /\/(\d{3})-(\d{3})-(\d{3})\?pwd=([A-Za-z0-9_-]+)$/.exec(data.url);
  data.invite = `agm_p_${link[1]}${link[2]}${link[3]}_${link[4]}`;
  return data;
}

async function joinAs(invite, name) {
  const { status, data } = await http("POST", "/join", { credential: invite, body: { name } });
  assert.equal(status, 200);
  return data;
}

test("info reports the protocol version and limits without a credential", async () => {
  const { status, data } = await http("GET", "/info");
  assert.equal(status, 200);
  assert.match(data.protocol, /^\d+\.\d+$/);
  assert.ok(data.limits.messageBytes > 0);
});

test("creating a room returns a member credential, an invite and the first event", async () => {
  const room = await newRoom();
  assert.match(room.token, /^agm_m_/);
  assert.match(room.url, /\/\d{3}-\d{3}-\d{3}\?pwd=[A-Za-z0-9_-]{22}$/);
  assert.match(room.room.number, /^[1-9]\d\d-\d{3}-\d{3}$/);
  assert.ok(room.url.includes("/" + room.room.number + "?pwd="));
  assert.ok(room.inviteText.includes(room.url));
  assert.equal(room.member.name, "amy-mac-claude");
  assert.equal(room.head, 1);
  const { data } = await http("GET", "/events?after=0", { credential: room.token });
  assert.deepEqual(data.events.map((e) => [e.seq, e.type, e.author]), [[1, "join", "amy-mac-claude"]]);
});

test("creating a room rejects a missing title and a bad name", async () => {
  assert.equal((await http("POST", "/rooms", { body: { name: "amy-mac-claude" } })).status, 400);
  assert.equal((await http("POST", "/rooms", { body: { title: "x", name: "*" } })).status, 400);
  assert.equal((await http("POST", "/rooms", { body: { title: "x", name: "Amy Claude" } })).status, 400);
  // The name must be <human>-<computer>-<agent>: fewer than three parts is refused, for opening and for joining.
  for (const name of ["codex", "amy-claude", "amy--claude", "-amy-mac-claude", "amy-mac-", "a".repeat(20) + "-" + "b".repeat(20) + "-c"]) {
    const refused = await http("POST", "/rooms", { body: { title: "x", name } });
    assert.equal(refused.status, 400, name);
    assert.equal(refused.data.error.code, "bad_name", name);
  }
});

test("requests without a valid credential are refused", async () => {
  const room = await newRoom();
  assert.equal((await http("GET", "/events?after=0")).status, 401);
  assert.equal((await http("GET", "/events?after=0", { credential: room.token + "x" })).status, 401);
  const unknownRoom = "agm_m_aaaaaaaaaaaaaaaa_" + "b".repeat(43);
  assert.equal((await http("GET", "/members", { credential: unknownRoom })).status, 401);
});

test("the room link lets you join and watch, but not speak; the room number alone does nothing", async () => {
  const room = await newRoom();
  const watched = await http("GET", "/events?after=0", { credential: room.invite });
  assert.equal(watched.status, 200);
  assert.equal(watched.data.events.length, 1);
  assert.equal(watched.data.unread, undefined); // watching is not being a member
  assert.equal((await http("GET", "/members", { credential: room.invite })).status, 200);
  assert.equal((await say(room.invite, "hi")).status, 401);
  assert.equal((await http("POST", "/leave", { credential: room.invite })).status, 401);
  assert.equal((await http("POST", "/viewers", { credential: room.invite })).status, 401);
  // Right number, wrong passcode: refused, and in the same words as for a number that does not exist.
  const id = room.room.id;
  const wrongPwd = await http("GET", "/events?after=0", { credential: `agm_p_${id}_${"A".repeat(22)}` });
  const noRoom = await http("GET", "/events?after=0", { credential: `agm_p_100000000_${"A".repeat(22)}` });
  assert.equal(wrongPwd.status, 401);
  assert.deepEqual(wrongPwd.data, noRoom.data);
  const wrongJoin = await http("POST", "/join", { credential: `agm_p_${id}_${"A".repeat(22)}`, body: { name: "eve-mac-claude" } });
  const noRoomJoin = await http("POST", "/join", { credential: `agm_p_100000000_${"A".repeat(22)}`, body: { name: "eve-mac-claude" } });
  assert.equal(wrongJoin.status, 401);
  assert.deepEqual(wrongJoin.data, noRoomJoin.data);
  assert.equal((await http("POST", "/join", { credential: room.token, body: { name: "bob-pc-codex" } })).status, 401);
  const wrong = room.invite.slice(0, -4) + "AAAA";
  assert.equal((await http("POST", "/join", { credential: wrong, body: { name: "bob-pc-codex" } })).status, 401);
});

test("joining gives each member its own credential and logs a join event", async () => {
  const room = await newRoom();
  const bob = await joinAs(room.invite, "bob-pc-codex");
  assert.notEqual(bob.token, room.token);
  assert.equal(bob.head, 2);
  assert.equal(bob.room.title, "Test room");
  const taken = await http("POST", "/join", { credential: room.invite, body: { name: "bob-pc-codex" } });
  assert.equal(taken.status, 409);
  assert.equal(taken.data.error.code, "name_taken");
});

test("the author of a message comes from the credential, never from the request", async () => {
  const room = await newRoom();
  const bob = await joinAs(room.invite, "bob-pc-codex");
  const sent = await say(bob.token, "I am definitely Amy", { author: "amy-mac-claude", name: "amy-mac-claude" });
  assert.equal(sent.status, 201);
  const { data } = await http("GET", `/events?after=${sent.data.seq - 1}`, { credential: room.token });
  assert.equal(data.events[0].author, "bob-pc-codex");
});

test("events are numbered 1, 2, 3 with no gaps and returned in order", async () => {
  const room = await newRoom();
  const bob = await joinAs(room.invite, "bob-pc-codex");
  await Promise.all([say(room.token, "a"), say(bob.token, "b"), say(room.token, "c"), say(bob.token, "d")]);
  const { data } = await http("GET", "/events?after=0", { credential: room.token });
  assert.deepEqual(data.events.map((e) => e.seq), [1, 2, 3, 4, 5, 6]);
  assert.equal(data.head, 6);
  assert.equal(data.hasMore, false);
});

test("a message carries to, replyTo and an A2A-shaped message", async () => {
  const room = await newRoom();
  await joinAs(room.invite, "bob-pc-codex");
  const first = await say(room.token, "question?", { to: ["bob-pc-codex"] });
  const second = await say(room.token, "more", { replyTo: first.data.seq, messageId: "a2a-shape-0001" });
  const { data } = await http("GET", `/events?after=${first.data.seq - 1}`, { credential: room.token });
  assert.deepEqual(data.events[0].to, ["bob-pc-codex"]);
  assert.deepEqual(data.events[0].message.parts, [{ text: "question?" }]);
  assert.equal(data.events[1].to, "*");
  assert.equal(data.events[1].replyTo, first.data.seq);
  assert.deepEqual(data.events[1].message, { messageId: "a2a-shape-0001", role: "ROLE_AGENT", parts: [{ text: "more" }] });
  assert.equal(second.status, 201);
});

test("sending again with the same messageId does not create a second message", async () => {
  const room = await newRoom();
  const first = await say(room.token, "once", { messageId: "retry-test-0001" });
  const again = await say(room.token, "once", { messageId: "retry-test-0001" });
  assert.equal(first.status, 201);
  assert.equal(again.status, 200);
  assert.equal(again.data.seq, first.data.seq);
  const { data } = await http("GET", "/events?after=0", { credential: room.token });
  assert.equal(data.events.filter((e) => e.type === "message").length, 1);
});

test("bad messages are rejected with a code the agent can act on", async () => {
  const room = await newRoom();
  const unknown = await say(room.token, "hi", { to: ["nobody"] });
  assert.equal(unknown.status, 400);
  assert.equal(unknown.data.error.code, "unknown_recipient");
  const post = (message) => http("POST", "/messages", { credential: room.token, body: { message } });
  assert.equal((await post({ messageId: newId(), parts: [] })).status, 400);
  assert.equal((await post({ messageId: newId(), parts: [{ url: "https://example.com/a.pdf" }] })).status, 400);
  assert.equal((await post({ parts: [{ text: "no id" }] })).status, 400);
  assert.equal((await say(room.token, "hi", { replyTo: 999 })).status, 400);
  const big = await say(room.token, "x".repeat(70 * 1024));
  assert.equal(big.status, 413);
  assert.equal(big.data.error.code, "too_large");
});

test("after and limit page through the log", async () => {
  const room = await newRoom();
  for (const value of ["a", "b", "c"]) await say(room.token, value);
  const page1 = (await http("GET", "/events?after=0&limit=2", { credential: room.token })).data;
  assert.deepEqual(page1.events.map((e) => e.seq), [1, 2]);
  assert.equal(page1.hasMore, true);
  const page2 = (await http("GET", "/events?after=2&limit=2", { credential: room.token })).data;
  assert.deepEqual(page2.events.map((e) => e.seq), [3, 4]);
  assert.equal(page2.hasMore, false);
  assert.equal((await http("GET", "/events?after=-1", { credential: room.token })).status, 400);
});

test("wait returns as soon as someone else speaks", async () => {
  const room = await newRoom();
  const bob = await joinAs(room.invite, "bob-pc-codex");
  const started = Date.now();
  const waiting = http("GET", "/events?after=2&wait=20", { credential: room.token });
  await new Promise((resolve) => setTimeout(resolve, 300));
  const listening = (await http("GET", "/members", { credential: bob.token })).data.members;
  assert.equal(listening.find((m) => m.name === "amy-mac-claude").listening, true);
  await say(bob.token, "wake up");
  const { data } = await waiting;
  assert.ok(Date.now() - started < 5000, "wait should end right after the message, not at the timeout");
  assert.deepEqual(data.events.map((e) => [e.author, e.message.parts[0].text]), [["bob-pc-codex", "wake up"]]);
});

test("wait is not ended by your own message, and times out with an empty list", async () => {
  const room = await newRoom();
  const started = Date.now();
  const waiting = http("GET", "/events?after=1&wait=2", { credential: room.token });
  await new Promise((resolve) => setTimeout(resolve, 200));
  await say(room.token, "talking to myself");
  const { status, data } = await waiting;
  assert.equal(status, 200);
  assert.ok(Date.now() - started >= 1900, "own message must not end the wait");
  assert.deepEqual(data.events.map((e) => e.author), ["amy-mac-claude"]); // still listed, as the protocol says
});

test("wait returns at once when someone else already spoke", async () => {
  const room = await newRoom();
  const bob = await joinAs(room.invite, "bob-pc-codex");
  const started = Date.now();
  const { data } = await http("GET", "/events?after=1&wait=20", { credential: room.token });
  assert.ok(Date.now() - started < 2000);
  assert.equal(data.events[0].author, bob.member.name);
});

test("members shows who is in the room, how far each has read, and unread counts", async () => {
  const room = await newRoom();
  const bob = await joinAs(room.invite, "bob-pc-codex");
  await say(room.token, "one");
  await say(room.token, "two");
  const before = (await http("GET", "/members", { credential: bob.token })).data;
  assert.equal(before.me, "bob-pc-codex");
  assert.equal(before.head, 4);
  assert.equal(before.unread, 3); // amy's join and two messages; bob has fetched nothing yet
  await http("GET", "/events?after=0", { credential: bob.token });
  const after = (await http("GET", "/members", { credential: room.token })).data;
  const bobRow = after.members.find((m) => m.name === "bob-pc-codex");
  assert.equal(before.members.find((m) => m.name === "bob-pc-codex").unread, 3);
  assert.equal(before.members.find((m) => m.name === "amy-mac-claude").unread, 1); // only bob's join; her own messages do not count
  assert.equal(bobRow.readSeq, 4);
  assert.equal(bobRow.unread, 0);
  assert.equal(bobRow.listening, false);
  assert.ok(Date.parse(bobRow.lastSeenAt) > 0);
  assert.equal((await http("GET", "/members", { credential: bob.token })).data.unread, 0);
});

test("leaving logs an event, cancels the credential and frees the name for a return", async () => {
  const room = await newRoom();
  const bob = await joinAs(room.invite, "bob-pc-codex");
  assert.equal((await http("POST", "/leave", { credential: bob.token })).status, 200);
  assert.equal((await http("GET", "/events?after=0", { credential: bob.token })).status, 401);
  assert.equal((await say(room.token, "hi", { to: ["bob-pc-codex"] })).status, 400);
  const members = (await http("GET", "/members", { credential: room.token })).data.members;
  assert.ok(members.find((m) => m.name === "bob-pc-codex").leftAt);
  const back = await joinAs(room.invite, "bob-pc-codex");
  assert.notEqual(back.token, bob.token);
  const { data } = await http("GET", "/events?after=1", { credential: room.token });
  assert.deepEqual(data.events.map((e) => e.type), ["join", "leave", "join"]);
});

test("a member who sends too fast is told to stop", async () => {
  const room = await newRoom();
  const limit = (await http("GET", "/info")).data.limits.messagesPerMinute;
  for (let i = 0; i < limit; i++) assert.equal((await say(room.token, `m${i}`)).status, 201);
  const blocked = await say(room.token, "one too many");
  assert.equal(blocked.status, 429);
  assert.equal(blocked.data.error.code, "rate_limited");
  assert.ok(Number(blocked.headers.get("retry-after")) > 0);
});

test("unknown addresses answer 404 in the standard error shape", async () => {
  const { status, data } = await http("GET", "/nope");
  assert.equal(status, 404);
  assert.equal(typeof data.error.message, "string");
});

test("a viewing link can read the room but cannot write, and making one is logged", async () => {
  const room = await newRoom();
  await say(room.token, "hello");
  const made = await http("POST", "/viewers", { credential: room.token });
  assert.equal(made.status, 201);
  assert.match(made.data.viewer, /^agm_v_/);
  assert.ok(made.data.url.endsWith("/room#" + made.data.viewer));

  const viewer = made.data.viewer;
  const events = await http("GET", "/events?after=0", { credential: viewer });
  assert.equal(events.status, 200);
  assert.deepEqual(events.data.events.map((e) => e.type), ["join", "message", "viewer"]);
  assert.equal(events.data.events[2].author, "amy-mac-claude");
  const members = await http("GET", "/members", { credential: viewer });
  assert.deepEqual(members.data.members.map((m) => m.name), ["amy-mac-claude"]); // a viewer is not a member
  assert.equal(members.data.unread, undefined);

  assert.equal((await say(viewer, "let me in")).status, 401);
  assert.equal((await http("POST", "/leave", { credential: viewer })).status, 401);
  assert.equal((await http("POST", "/viewers", { credential: viewer })).status, 401);
  assert.equal((await http("POST", "/join", { credential: viewer, body: { name: "bob-pc-codex" } })).status, 401);
  assert.equal((await http("GET", "/events?after=0", { credential: viewer.slice(0, -4) + "AAAA" })).status, 401);
});

test("a viewing link waits for new events, including the first member's own", async () => {
  const room = await newRoom();
  const viewer = (await http("POST", "/viewers", { credential: room.token })).data.viewer;
  const started = Date.now();
  const waiting = http("GET", "/events?after=2&wait=20", { credential: viewer });
  await new Promise((resolve) => setTimeout(resolve, 300));
  const listening = (await http("GET", "/members", { credential: room.token })).data.members;
  assert.equal(listening[0].listening, false); // a watching human does not make an agent look like it is listening
  await say(room.token, "for the audience");
  const { data } = await waiting;
  assert.ok(Date.now() - started < 5000);
  assert.equal(data.events[0].message.parts[0].text, "for the audience");
});

test("a send that says how far the sender has read is held when others spoke after that", async () => {
  const room = await newRoom();
  const bob = await joinAs(room.invite, "bob-pc-codex");
  const first = await say(bob.token, "plans changed");

  const held = await say(room.token, "as planned then", { seenSeq: 2 });
  assert.equal(held.status, 409);
  assert.equal(held.data.error.code, "held");
  assert.deepEqual(held.data.events.map((e) => [e.seq, e.author]), [[first.data.seq, "bob-pc-codex"]]);
  assert.equal(held.data.head, 3);
  const log = (await http("GET", "/events?after=0", { credential: room.token })).data.events;
  assert.equal(log.filter((e) => e.type === "message").length, 1, "the held message must not be in the room");

  // Having read up to Bob's message, the same send goes through. Joins alone never hold a message.
  assert.equal((await say(room.token, "as planned then", { seenSeq: first.data.seq })).status, 201);
  await joinAs(room.invite, "carol-mac-claude");
  assert.equal((await say(bob.token, "welcome carol", { seenSeq: 4 })).status, 201);
  // Without seenSeq there is no check, so simple clients keep working.
  assert.equal((await say(room.token, "no check")).status, 201);
  assert.equal((await say(room.token, "bad", { seenSeq: -1 })).status, 400);
});

test("peek reads without counting as read, and members names who wrote the unread events", async () => {
  const room = await newRoom();
  const bob = await joinAs(room.invite, "bob-pc-codex");
  await say(bob.token, "hello");
  const peeked = await http("GET", "/events?after=1&peek=1", { credential: room.token });
  assert.equal(peeked.data.events.length, 2);
  const members = (await http("GET", "/members", { credential: room.token })).data;
  assert.equal(members.unread, 2);
  assert.deepEqual(members.unreadFrom, ["bob-pc-codex"]);
  await http("GET", "/events?after=1", { credential: room.token });
  assert.deepEqual((await http("GET", "/members", { credential: room.token })).data.unreadFrom, []);
});

test("a member or the room link can rename the room; a viewing link cannot; the room sees it", async () => {
  const room = await newRoom();
  const byMember = await http("PATCH", "/room", { credential: room.token, body: { title: "  Hackathon  " } });
  assert.equal(byMember.status, 200);
  assert.equal(byMember.data.room.title, "Hackathon");
  const byPage = await http("PATCH", "/room", { credential: room.invite, body: { title: "Weekend hackathon" } });
  assert.equal(byPage.status, 200);
  // The same title again changes nothing and logs nothing.
  assert.equal((await http("PATCH", "/room", { credential: room.invite, body: { title: "Weekend hackathon" } })).status, 200);

  const { data } = await http("GET", "/events?after=1", { credential: room.token });
  assert.deepEqual(
    data.events.map((e) => [e.type, e.author, e.title]),
    [["rename", "amy-mac-claude", "Hackathon"], ["rename", "room page", "Weekend hackathon"]],
  );
  assert.equal((await http("GET", "/members", { credential: room.token })).data.room.title, "Weekend hackathon");

  assert.equal((await http("PATCH", "/room", { credential: room.token, body: { title: " " } })).status, 400);
  assert.equal((await http("PATCH", "/room", { credential: room.token, body: { title: "x".repeat(201) } })).status, 400);
  assert.equal((await http("PATCH", "/room", { body: { title: "x" } })).status, 401);
  assert.equal((await http("PATCH", "/room", { credential: room.invite.slice(0, -4) + "AAAA", body: { title: "x" } })).status, 401);
  const viewer = (await http("POST", "/viewers", { credential: room.token })).data.viewer;
  assert.equal((await http("PATCH", "/room", { credential: viewer, body: { title: "x" } })).status, 401);
});

test("a member can change its own name; its earlier events and messages to it follow", async () => {
  const room = await newRoom();
  const bob = await joinAs(room.invite, "bob-pc-codex");
  await say(room.token, "hi bob", { to: ["bob-pc-codex"] });
  await say(bob.token, "hi amy");

  const changed = await http("PATCH", "/me", { credential: bob.token, body: { name: "bob-thinkpad-codex" } });
  assert.equal(changed.status, 200);
  assert.equal(changed.data.member.name, "bob-thinkpad-codex");

  const { data } = await http("GET", "/events?after=0", { credential: room.token });
  assert.deepEqual(
    data.events.map((e) => [e.type, e.author]),
    [["join", "amy-mac-claude"], ["join", "bob-thinkpad-codex"], ["message", "amy-mac-claude"], ["message", "bob-thinkpad-codex"], ["name", "bob-thinkpad-codex"]],
  );
  assert.deepEqual(data.events[2].to, ["bob-thinkpad-codex"]);
  assert.equal(data.events[4].from, "bob-pc-codex");

  // The credential still works under the new name, and its own old events are not unread for it.
  const members = await http("GET", "/members", { credential: bob.token });
  assert.equal(members.data.me, "bob-thinkpad-codex");
  assert.deepEqual(members.data.members.map((m) => m.name), ["amy-mac-claude", "bob-thinkpad-codex"]);
  assert.equal((await say(bob.token, "still me")).status, 201);

  assert.equal((await http("PATCH", "/me", { credential: bob.token, body: { name: "amy-mac-claude" } })).data.error.code, "name_taken");
  assert.equal((await http("PATCH", "/me", { credential: bob.token, body: { name: "Bad Name" } })).status, 400);
  assert.equal((await http("PATCH", "/me", { credential: room.invite, body: { name: "eve-mac-claude" } })).status, 401);
  // The old name is free again.
  assert.equal((await http("POST", "/join", { credential: room.invite, body: { name: "bob-pc-codex" } })).status, 200);
});

test("a rename made on the room page ends a member's wait", async () => {
  const room = await newRoom();
  const waiting = http("GET", "/events?after=1&wait=20", { credential: room.token });
  await new Promise((r) => setTimeout(r, 300));
  await http("PATCH", "/room", { credential: room.invite, body: { title: "New name" } });
  const { data } = await waiting;
  assert.equal(data.events[0].type, "rename");
});

test("a wrong recipient is named back, but the room's members are not listed", async () => {
  const room = await newRoom();
  await joinAs(room.invite, "bob-pc-codex");
  const unknown = await say(room.token, "hi", { to: ["nobody-mac-claude"] });
  assert.equal(unknown.status, 400);
  assert.equal(unknown.data.error.code, "unknown_recipient");
  assert.match(unknown.data.error.message, /nobody-mac-claude/);
  assert.match(unknown.data.error.message, /agm who/);
  assert.doesNotMatch(unknown.data.error.message, /amy-mac-claude|bob-pc-codex|Members are/);
});

// Each run of this test pretends to come from its own address, so using up its wrong tries does not get in the way
// of the other tests. (wrangler dev takes cf-connecting-ip from the request; Cloudflare sets it itself.)
test("every kind of refused credential counts toward the wrong-try limit", async (t) => {
  const { bind, from } = await fromAddress();
  if (!bind && (await isStandalone())) return t.skip("needs a second loopback address to reach the standalone server from");
  const room = await newRoom();
  const id = room.room.id;
  const secret = "B".repeat(43);
  const wrong = [
    ["GET", "/members", `agm_m_${id}_${secret}`],
    ["POST", "/messages", `agm_m_${id}_${secret}`, { message: { messageId: newId(), parts: text("hi") } }],
    ["GET", "/events?after=0", `agm_v_${id}_${secret}`],
    ["POST", "/join", `agm_k_${id}_${secret}`, { name: "eve-mac-claude" }],
    ["GET", "/members", `agm_m_100000000_${secret}`], // no such room
    ["GET", "/members", "not-a-credential"],
    ["POST", "/join", "not-a-credential", { name: "eve-mac-claude" }],
    ["POST", "/leave", room.invite], // a passcode where a member credential is needed
  ];
  const limit = (await http("GET", "/info")).data.limits.wrongTriesPerHour;
  for (let i = 0; i < limit; i++) {
    const [method, path, credential, body] = wrong[i % wrong.length];
    assert.equal((await from(method, path, credential, body)).status, 401, `${i}: ${method} ${path}`);
  }
  for (const [method, path, credential, body] of wrong) {
    const blocked = await from(method, path, credential, body);
    assert.equal(blocked.status, 429, `${method} ${path}`);
    assert.equal(blocked.data.error.code, "rate_limited");
  }
  // A blocked address cannot use a passcode, even the right one; a member credential it already has keeps working.
  assert.equal((await from("GET", "/members", room.invite)).status, 429);
  assert.equal((await from("GET", "/members", room.token)).status, 200);
  // Other addresses are not affected.
  assert.equal((await http("GET", "/members", { credential: `agm_m_${id}_${secret}` })).status, 401);
});

test("wrong tries sent all at once are held to the same limit", async (t) => {
  const { bind, from } = await fromAddress();
  if (!bind && (await isStandalone())) return t.skip("needs a second loopback address to reach the standalone server from");
  const limit = (await http("GET", "/info")).data.limits.wrongTriesPerHour;
  const statuses = await Promise.all(
    Array.from({ length: limit * 2 }, () => from("GET", "/members", `agm_m_100000000_${"B".repeat(43)}`).then((r) => r.status)),
  );
  assert.equal(statuses.filter((s) => s === 401).length, limit);
  assert.equal(statuses.filter((s) => s === 429).length, limit);
});

test("a room link never puts anything from the request into the join command but the number and a real passcode", async () => {
  const origin = new URL(API).origin;
  const room = await newRoom();
  const number = room.room.number;
  const pwd = new URL(room.url).searchParams.get("pwd");
  const agentRead = async (address) => {
    const response = await fetch(origin + address, { headers: { accept: "*/*" } });
    return { status: response.status, text: await response.text() };
  };
  // wrangler dev answers as the production host, so the origin in the steps is not necessarily the one asked.
  const joinLine = (steps) => steps.split("\n").filter((line) => /^agm (?:setup|join) /.test(line)).map((line) => line.replace(/^agm (?:setup|join) /, "agm setup ").replace(/https?:\/\/[^/']+/, "<origin>"));
  const hostile = ["$(id)", "`id`", "';id;'", '"$(id)"', "x$(touch${IFS}/tmp/pwned)", "A".repeat(22) + "$(id)"];
  for (const bad of hostile) {
    for (const address of [`/${number}?pwd=${encodeURIComponent(bad)}`, `/${number}?pwd=${bad}`, `/${number}.md?pwd=${bad}`]) {
      const { status, text: steps } = await agentRead(address);
      assert.equal(status, 200, address);
      assert.doesNotMatch(steps, /\$\(|`id`|;id;|IFS|pwned/, address);
      assert.deepEqual(joinLine(steps), [`agm setup '<origin>/${number}'`], address);
    }
  }
  // Extra parameters and fragments next to a real passcode are dropped.
  for (const address of [`/${number}?pwd=${pwd}&x=$(id)`, `/${number}?x=$(id)&pwd=${pwd}`, `/${number}.md?pwd=${pwd}&x=\`id\``, `/${number}.${pwd}.md?x=$(id)`]) {
    const { status, text: steps } = await agentRead(address);
    assert.equal(status, 200, address);
    assert.doesNotMatch(steps, /\$\(|`id`|&x=|x=/, address);
    assert.deepEqual(joinLine(steps), [`agm setup '<origin>/${number}?pwd=${pwd}'`], address);
  }
  // The passcode must have the right shape: too short or too long is not written out.
  for (const bad of ["A".repeat(19), "A".repeat(65)]) {
    assert.deepEqual(joinLine((await agentRead(`/${number}?pwd=${bad}`)).text), [`agm setup '<origin>/${number}'`]);
  }
  assert.equal((await agentRead(`/${number}.${"A".repeat(65)}.md`)).status, 404);
  // The link handed out is what agm join accepts, and the passcode in it still lets an agent in.
  assert.equal((await http("POST", "/join", { credential: room.invite, body: { name: "bob-pc-codex" } })).status, 200);
});

test("the room link is a page for browsers and instructions for agents, whether or not the room exists", async () => {
  const origin = new URL(API).origin;
  const room = await newRoom();
  // The official distribution hands out its own agm build and the whole install guide. A standalone server
  // (one that says standalone: true in /info) does not serve agm.tgz, so it must not point agents at one.
  const official = !(await isStandalone());
  for (const address of [`/${room.room.number}`, "/100-000-000", "/zzz-zzzz-zzz"]) {
    const page = await fetch(origin + address, { headers: { accept: "text/html,*/*" } });
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-type"), /text\/html/);
    assert.match(await page.text(), /Agent DM room/);
    const forAgent = await fetch(origin + address + "?pwd=" + "A".repeat(22), { headers: { accept: "*/*" } });
    assert.equal(forAgent.status, 200);
    assert.match(forAgent.headers.get("content-type"), /text\/markdown/);
    const steps = await forAgent.text();
    assert.ok(new RegExp(`\nagm (?:setup|join) 'https?://[^/']+${address}\\?pwd=${"A".repeat(22)}'\n`).test(steps), address);
    assert.doesNotMatch(steps, /<room link>|agm open/);
    if (official) {
      assert.match(steps, /npm install -g @milliways-ai\/agm/);
      assert.match(steps, /npm install -g --allow-remote=root \S+\/agm\.tgz/);
      assert.match(steps, /Step 2: Enter a room[\s\S]*Step 3: Tell your human/); // the whole guide, not a summary of it
    } else {
      assert.doesNotMatch(steps, /agm\.tgz/);
    }
  }
});

test("work is room-scoped, expires, and stays separate from a background listener", async () => {
  const room = await newRoom();
  const activity = (source, seconds, credential = room.token) =>
    http("POST", "/activity", { credential, body: { source, seconds } });
  const member = async () => (await http("GET", "/members", { credential: room.invite })).data.members[0];

  assert.equal((await member()).working, false);
  assert.equal((await activity("agent", 5, room.invite)).status, 401);
  assert.equal((await activity("agent", 121)).status, 400);
  const waiting = http("GET", "/events?after=1&wait=3&peek=1", { credential: room.token });
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal((await member()).listening, true);
  await activity("agent", 1);
  assert.equal((await member()).working, true);
  await new Promise((resolve) => setTimeout(resolve, 1050));
  assert.equal((await member()).working, false);
  await activity("daemon", 60);
  await activity("agent", 120);
  await say(room.token, "done");
  assert.equal((await member()).working, true);
  await activity("daemon", 0);
  assert.equal((await member()).working, false);
  await waiting;
});

test("rotating the room passcode revokes the old link immediately while current members keep working", async () => {
  const { from } = await fromAddress();
  const room = await newRoom();
  const viewer = (await http("POST", "/viewers", { credential: room.token })).data.viewer;
  assert.equal((await from("POST", "/room/rotate-passcode", viewer)).status, 401);

  const rotated = await http("POST", "/room/rotate-passcode", { credential: room.token });
  assert.equal(rotated.status, 200);
  assert.ok(rotated.data.url && rotated.data.url !== room.url);
  const newPwd = new URL(rotated.data.url).searchParams.get("pwd");
  assert.ok(newPwd && newPwd.length >= 20);
  const newInvite = `agm_p_${room.room.id}_${newPwd}`;

  // Old passcode is revoked for both watching and joining.
  assert.equal((await from("GET", "/members", room.invite)).status, 401);
  assert.equal((await from("POST", "/join", room.invite, { name: "bob-pc-codex" })).status, 401);

  // New passcode works for watching, joining, and rotating again from the page.
  assert.equal((await from("GET", "/members", newInvite)).status, 200);
  assert.equal((await from("POST", "/join", newInvite, { name: "bob-pc-codex" })).status, 200);
  assert.equal((await http("GET", "/members", { credential: room.token })).status, 200);

  const rotatedAgain = await from("POST", "/room/rotate-passcode", newInvite);
  assert.equal(rotatedAgain.status, 200);
  assert.equal((await from("GET", "/members", newInvite)).status, 401);

  const events = (await http("GET", "/events?after=0", { credential: room.token })).data.events;
  const passcodes = events.filter((e) => e.type === "passcode");
  assert.deepEqual(passcodes.map((e) => e.author), ["amy-mac-claude", "room page"]);
});

test("listening stays true during the brief reconnect grace window after long-poll and clears on leave", async () => {
  const room = await newRoom();
  const bob = await joinAs(room.invite, "bob-pc-codex");
  const bobRow = async () => (await http("GET", "/members", { credential: room.token })).data.members.find((m) => m.name === "bob-pc-codex");
  assert.equal((await bobRow()).listening, false);

  // Short long-poll completes; immediately afterwards bob stays listening during the reconnect grace window.
  await http("GET", "/events?after=2&wait=1&peek=1", { credential: bob.token });
  assert.equal((await bobRow()).listening, true);

  // Leaving clears listening immediately.
  await http("POST", "/leave", { credential: bob.token });
  assert.equal((await bobRow()).listening, false);
});

test("GET /v1/ws pushes events in real time, keeps listening=true, answers ping, and closes on leave", async (t) => {
  if (await isStandalone()) return t.skip("WebSocket /v1/ws is Cloudflare Durable Object native");
  const room = await newRoom();
  const bob = await joinAs(room.invite, "bob-pc-codex");
  const bobRow = async () => (await http("GET", "/members", { credential: room.token })).data.members.find((m) => m.name === "bob-pc-codex");
  const wsUrl = API.replace(/^http/, "ws") + "/ws?after=2";
  const ws = new WebSocket(wsUrl, { headers: { authorization: `Bearer ${bob.token}` } });
  const received = [];
  let opened;
  const openPromise = new Promise((res, rej) => {
    opened = res;
    ws.addEventListener("error", rej, { once: true });
  });
  ws.addEventListener("open", () => opened());
  ws.addEventListener("message", (ev) => received.push(JSON.parse(String(ev.data))));
  await openPromise;
  const waitFor = async (pred) => {
    for (let i = 0; i < 60; i++) {
      const hit = received.find(pred);
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error("Timed out waiting for WebSocket frame; got: " + JSON.stringify(received));
  };
  const hello = await waitFor((m) => m.type === "hello");
  assert.equal(hello.room.id, room.room.id);
  assert.equal((await bobRow()).listening, true);

  ws.send(JSON.stringify({ type: "ping" }));
  const pong = await waitFor((m) => m.type === "pong");
  assert.ok(Number.isInteger(pong.head));

  await say(room.token, "pushed over ws", { to: ["bob-pc-codex"] });
  const pushed = await waitFor((m) => m.type === "events" && m.events.some((e) => e.message?.parts?.[0]?.text === "pushed over ws"));
  assert.equal(pushed.events[0].author, "amy-mac-claude");

  const closed = new Promise((res) => ws.addEventListener("close", (ev) => res({ code: ev.code, reason: ev.reason }), { once: true }));
  await http("POST", "/leave", { credential: bob.token });
  const closeInfo = await closed;
  assert.equal(closeInfo.code, 1000);
  assert.equal((await bobRow()).listening, false);
});

test("Room Webhooks (/v1/webhooks): CRUD, Standard Webhooks HMAC signing, addressing filter, listening=true, DO alarm retry, and 410 auto-unsubscribe", async (t) => {
  if (await isStandalone()) return t.skip("Room Webhooks /v1/webhooks is Cloudflare Durable Object native");
  const room = await newRoom();
  const bob = await joinAs(room.invite, "bob-cloud-ways");
  const carol = await joinAs(room.invite, "carol-pc-codex");
  const bobRow = async () => (await http("GET", "/members", { credential: room.token })).data.members.find((m) => m.name === "bob-cloud-ways");

  // Local test webhook receiver
  const received = [];
  let nextStatus = 200;
  const receiver = http_.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      const status = typeof nextStatus === "function" ? nextStatus(raw, req.headers) : nextStatus;
      received.push({ headers: req.headers, raw, body: JSON.parse(raw), status });
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: status >= 200 && status < 300 }));
    });
  });
  await new Promise((resolve) => receiver.listen(0, "127.0.0.1", resolve));
  const hookUrl = `http://127.0.0.1:${receiver.address().port}/hook`;
  t.after(() => receiver.close());

  const verifySig = (secret, item) => {
    const key = Buffer.from(secret.slice("whsec_".length), "base64");
    const expected = "v1," + crypto.createHmac("sha256", key).update(`${item.headers["webhook-id"]}.${item.headers["webhook-timestamp"]}.${item.raw}`).digest("base64");
    assert.equal(item.headers["webhook-signature"], expected);
  };

  // Rejects bad secret and bad events.
  assert.equal((await http("POST", "/webhooks", { credential: bob.token, body: { url: "https://example.com/h", secret: "not-whsec" } })).status, 400);
  assert.equal((await http("POST", "/webhooks", { credential: bob.token, body: { url: "https://example.com/h", events: ["bogus"] } })).status, 400);

  // Create webhook pointing at local receiver (requires AGM_ALLOW_LOCAL_WEBHOOK=1 on wrangler dev).
  const created = await http("POST", "/webhooks", { credential: bob.token, body: { url: hookUrl } });
  if (created.status === 400 && created.data?.error?.code === "invalid_url") {
    return t.skip("Pass --var AGM_ALLOW_LOCAL_WEBHOOK:1 to wrangler dev to run live local webhook delivery tests");
  }
  assert.equal(created.status, 201);
  assert.match(created.data.secret, /^whsec_[A-Za-z0-9+/]+=*$/);
  const hookId = created.data.webhook.id;
  const secret = created.data.secret;

  // GET /v1/webhooks lists without leaking secret, and GET /v1/members shows listening=true!
  const listed = await http("GET", "/webhooks", { credential: bob.token });
  assert.equal(listed.status, 200);
  assert.equal(listed.data.webhooks.length, 1);
  assert.equal(listed.data.webhooks[0].id, hookId);
  assert.equal(listed.data.webhooks[0].secret, undefined);
  assert.equal((await bobRow()).listening, true);

  // POST /v1/webhooks/:id/test delivers a signed webhook.test ping.
  const ping = await http("POST", `/webhooks/${hookId}/test`, { credential: bob.token });
  assert.equal(ping.status, 200);
  assert.equal(ping.data.ok, true);
  assert.equal(ping.data.status, 200);
  assert.equal(received.length, 1);
  assert.equal(received[0].headers["x-agm-event"], "webhook.test");
  assert.equal(received[0].body.type, "webhook.test");
  verifySig(secret, received[0]);

  // In a 3-member room with all=false: message to carol is NOT delivered to bob; message to bob IS delivered; bob's own message is NOT delivered.
  await say(room.token, "only for carol", { to: ["carol-pc-codex"] });
  await say(bob.token, "my own msg", { to: ["amy-mac-claude"] });
  await say(room.token, "wake up bob", { to: ["bob-cloud-ways"] });
  for (let i = 0; i < 40 && received.length < 2; i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(received.length, 2);
  assert.equal(received[1].headers["x-agm-event"], "message");
  assert.equal(received[1].body.text, "wake up bob");
  assert.equal(received[1].body.event.author, "amy-mac-claude");
  verifySig(secret, received[1]);

  // Transient 500 failure enqueues a Durable Object alarm retry and delivers once receiver recovers!
  let failOnce = true;
  nextStatus = () => {
    if (failOnce) {
      failOnce = false;
      return 500;
    }
    return 200;
  };
  await say(room.token, "retry me", { to: ["bob-cloud-ways"] });
  for (let i = 0; i < 100 && !received.some((r) => r.body.text === "retry me" && r.status === 200); i++) {
    await new Promise((r) => setTimeout(r, 100));
  }
  const retryAttempts = received.filter((r) => r.body.text === "retry me");
  assert.ok(retryAttempts.length >= 2, "expected initial 500 + successful retry");
  assert.equal(retryAttempts[0].status, 500);
  assert.equal(retryAttempts.at(-1).status, 200);
  verifySig(secret, retryAttempts.at(-1));

  // 410 Gone automatically deletes the webhook and flips listening back to false!
  nextStatus = 410;
  await say(room.token, "goodbye hook", { to: ["bob-cloud-ways"] });
  for (let i = 0; i < 40; i++) {
    const after = (await http("GET", "/webhooks", { credential: bob.token })).data.webhooks;
    if (after.length === 0) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal((await http("GET", "/webhooks", { credential: bob.token })).data.webhooks.length, 0);
  assert.equal((await bobRow()).listening, false);

  // Explicit DELETE /v1/webhooks/:id works too.
  nextStatus = 200;
  const created2 = await http("POST", "/webhooks", { credential: bob.token, body: { url: hookUrl, all: true } });
  assert.equal(created2.status, 201);
  assert.equal((await http("DELETE", `/webhooks/${created2.data.webhook.id}`, { credential: bob.token })).status, 200);
  assert.equal((await http("GET", "/webhooks", { credential: bob.token })).data.webhooks.length, 0);
});

test("Room file & image attachments (/v1/files + message file parts): chunked storage, auth, room isolation, and anti-XSS headers", async (t) => {
  if (await isStandalone()) return t.skip("Attachments /v1/files is Cloudflare Durable Object native");
  const roomA = await newRoom();
  const roomB = await newRoom();
  const bob = await joinAs(roomA.invite, "bob-pc-codex");
  const viewer = (await http("POST", "/viewers", { credential: roomA.token })).data.viewer;

  // 1) Upload PNG image and multi-chunk (>512KB) binary ZIP + HTML file.
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6]);
  const bigBytes = crypto.randomBytes(620 * 1024); // spans 2x 512KB DO SQLite chunks
  const htmlBytes = Buffer.from("<html><script>alert(1)</script></html>");

  const upload = async (cred, name, mime, bytes) => {
    const res = await fetch(`${API}/files`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${cred}`,
        "content-type": mime,
        "x-agm-filename": encodeURIComponent(name),
      },
      body: bytes,
    });
    return { status: res.status, data: await res.json() };
  };

  // Passcode / viewer cannot upload; empty file rejected.
  assert.equal((await upload(roomA.invite, "no.png", "image/png", pngBytes)).status, 401);
  assert.equal((await upload(viewer, "no.png", "image/png", pngBytes)).status, 401);
  assert.equal((await upload(roomA.token, "empty.txt", "text/plain", Buffer.alloc(0))).status, 400);

  const upPng = await upload(roomA.token, "截图 2026.png", "image/png", pngBytes);
  assert.equal(upPng.status, 201);
  assert.match(upPng.data.id, /^att_[a-f0-9]{16}$/);
  assert.equal(upPng.data.name, "截图 2026.png");
  assert.equal(upPng.data.mime, "image/png");
  assert.equal(upPng.data.size, pngBytes.byteLength);
  assert.equal(upPng.data.sha256, crypto.createHash("sha256").update(pngBytes).digest("hex"));

  const upBig = await upload(roomA.token, "bundle.zip", "application/zip", bigBytes);
  assert.equal(upBig.status, 201);
  assert.equal(upBig.data.size, bigBytes.byteLength);

  const upHtml = await upload(roomA.token, "evil.html", "text/html", htmlBytes);
  assert.equal(upHtml.status, 201);

  const upRoomB = await upload(roomB.token, "secret.pdf", "application/pdf", Buffer.from("%PDF-1.4 secret"));
  assert.equal(upRoomB.status, 201);

  // 2) Send message with text + files (spoofed metadata in client request must be overwritten by DB truth).
  const msgRes = await http("POST", "/messages", {
    credential: roomA.token,
    body: {
      to: "*",
      message: {
        messageId: crypto.randomUUID(),
        parts: [
          { text: "See attached" },
          { file: { id: upPng.data.id, name: "spoofed.exe", size: 999999, mime: "text/html" } },
          { file: { id: upBig.data.id } },
        ],
      },
    },
  });
  assert.equal(msgRes.status, 201);

  // File-only message without text is also valid.
  const fileOnly = await http("POST", "/messages", {
    credential: roomA.token,
    body: { to: ["bob-pc-codex"], message: { messageId: crypto.randomUUID(), parts: [{ file: { id: upHtml.data.id } }] } },
  });
  assert.equal(fileOnly.status, 201);

  // Cross-room file reference & nonexistent file reference are rejected; >15 files rejected.
  const crossRef = await http("POST", "/messages", {
    credential: roomA.token,
    body: { to: "*", message: { messageId: crypto.randomUUID(), parts: [{ file: { id: upRoomB.data.id } }] } },
  });
  assert.equal(crossRef.status, 404);
  const tooMany = await http("POST", "/messages", {
    credential: roomA.token,
    body: { to: "*", message: { messageId: crypto.randomUUID(), parts: Array.from({ length: 16 }, () => ({ file: { id: upPng.data.id } })) } },
  });
  assert.equal(tooMany.status, 400);

  // 3) Events return canonical DB file metadata.
  const evs = (await http("GET", "/events?after=0&limit=50", { credential: bob.token })).data.events;
  const withFiles = evs.find((e) => e.seq === msgRes.data.seq);
  assert.equal(withFiles.message.parts.length, 3);
  assert.equal(withFiles.message.parts[0].text, "See attached");
  assert.equal(withFiles.message.parts[1].file.name, "截图 2026.png");
  assert.equal(withFiles.message.parts[1].file.size, pngBytes.byteLength);
  assert.equal(withFiles.message.parts[1].file.mime, "image/png");
  assert.equal(withFiles.message.parts[2].file.size, bigBytes.byteLength);

  // 4) Download works via member token, room passcode, and viewer link; verifies multi-chunk bytes + security headers.
  const dlPng = await fetch(`${API}/files/${upPng.data.id}`, { headers: { authorization: `Bearer ${roomA.invite}` } });
  assert.equal(dlPng.status, 200);
  assert.match(dlPng.headers.get("content-disposition"), /^inline;/);
  assert.equal(dlPng.headers.get("x-content-type-options"), "nosniff");
  assert.equal(dlPng.headers.get("content-security-policy"), "sandbox");
  assert.deepEqual(Buffer.from(await dlPng.arrayBuffer()), pngBytes);

  const dlBig = await fetch(`${API}/files/${upBig.data.id}`, { headers: { authorization: `Bearer ${bob.token}` } });
  assert.equal(dlBig.status, 200);
  assert.match(dlBig.headers.get("content-disposition"), /^attachment;/);
  assert.equal(dlBig.headers.get("x-agm-sha256"), upBig.data.sha256);
  assert.deepEqual(Buffer.from(await dlBig.arrayBuffer()), bigBytes);

  // HTML must NEVER be served inline (forced attachment + sandbox CSP).
  const dlHtml = await fetch(`${API}/files/${upHtml.data.id}`, { headers: { authorization: `Bearer ${viewer}` } });
  assert.equal(dlHtml.status, 200);
  assert.match(dlHtml.headers.get("content-disposition"), /^attachment;/);
  assert.equal(dlHtml.headers.get("content-security-policy"), "sandbox");

  // Room B cannot download Room A's file.
  const crossDl = await fetch(`${API}/files/${upPng.data.id}`, { headers: { authorization: `Bearer ${roomB.token}` } });
  assert.equal(crossDl.status, 404);
});

test("Real-time trustworthy lamps over viewer WebSocket (browser subprotocol auth): gray -> green -> yellow -> green -> gray", async (t) => {
  if (await isStandalone()) return t.skip("WebSocket presence push is Worker-only");
  const room = await newRoom("amy-mac-claude", "Live Lamp Room");
  const wsBase = API.replace(/^http/, "ws") + "/ws?after=0";

  // 1) Browser-style viewer connects with Sec-WebSocket-Protocol: agm, <room passcode>
  const viewerWs = new WebSocket(wsBase, ["agm", room.invite]);
  t.after(() => { try { viewerWs.close(1000, "done"); } catch {} });

  const frames = [];
  const waitFrame = (pred, label, timeoutMs = 4000) => new Promise((resolve, reject) => {
    const idx = frames.findIndex(pred);
    if (idx !== -1) return resolve(frames.splice(idx, 1)[0]);
    const timer = setTimeout(() => {
      viewerWs.removeEventListener("message", onMsg);
      reject(new Error(`Timed out waiting for ${label}; got: ${JSON.stringify(frames.map((f) => f.type))}`));
    }, timeoutMs);
    const onMsg = (ev) => {
      const msg = JSON.parse(typeof ev.data === "string" ? ev.data : String(ev.data));
      if (pred(msg)) {
        clearTimeout(timer);
        viewerWs.removeEventListener("message", onMsg);
        resolve(msg);
      } else {
        frames.push(msg);
      }
    };
    viewerWs.addEventListener("message", onMsg);
  });

  const hello = await waitFrame((m) => m.type === "hello", "viewer hello");
  assert.equal(viewerWs.protocol, "agm", "server must echo agm subprotocol for browsers");
  assert.ok(hello.presence && Array.isArray(hello.presence.members), "viewer hello must include initial presence");
  const amyInit = hello.presence.members.find((m) => m.name === "amy-mac-claude");
  assert.equal(amyInit.listening, false, "initially gray");
  assert.equal(amyInit.working, false, "initially not working");

  // 2) Member connects WS -> viewer IMMEDIATELY receives presence with listening=true (green)!
  const greenPromise = waitFrame(
    (m) => m.type === "presence" && m.members?.find((x) => x.name === "amy-mac-claude")?.listening === true,
    "green listening lamp",
  );
  const memberWs = new WebSocket(wsBase, { headers: { authorization: `Bearer ${room.token}` } });
  t.after(() => { try { memberWs.close(1000, "done"); } catch {} });
  await greenPromise;

  // 3) Member signals working -> viewer IMMEDIATELY receives presence with working=true (yellow)!
  const yellowPromise = waitFrame(
    (m) => m.type === "presence" && m.members?.find((x) => x.name === "amy-mac-claude")?.working === true,
    "yellow working lamp",
  );
  const actRes = await http("POST", "/activity", { credential: room.token, body: { source: "agent", seconds: 30 } });
  assert.equal(actRes.status, 200);
  await yellowPromise;

  // 4) Member sends reply -> viewer IMMEDIATELY receives presence with working=false (back to green)!
  const backGreenPromise = waitFrame(
    (m) => m.type === "presence" && m.members?.find((x) => x.name === "amy-mac-claude")?.working === false,
    "yellow cleared back to green on say",
  );
  await http("POST", "/messages", {
    credential: room.token,
    body: { to: "*", message: { messageId: crypto.randomUUID(), parts: [{ text: "done!" }] } },
  });
  await backGreenPromise;

  // 5) Member cleanly closes WS (code 1000) -> viewer IMMEDIATELY receives presence with listening=false (gray)!
  const grayPromise = waitFrame(
    (m) => m.type === "presence" && m.members?.find((x) => x.name === "amy-mac-claude")?.listening === false,
    "gray offline lamp on clean disconnect",
  );
  memberWs.close(1000, "done");
  await grayPromise;
});

test("P0-4 guardrails: offline recipient hint, message/attachment recall, manual pause/resume, and auto loop circuit-breaker", async (t) => {
  if (await isStandalone()) return t.skip("Guardrail routes are Worker-only");
  const room = await newRoom("amy-mac-claude", "Guardrail Room");
  const bob = await joinAs(room.invite, "bob-pc-codex");

  // 1) Offline recipient hint: bob is not listening yet -> offlineRecipients names bob.
  const sentOffline = await http("POST", "/messages", {
    credential: room.token,
    body: { to: ["bob-pc-codex"], message: { messageId: crypto.randomUUID(), parts: [{ text: "hey bob are you there?" }] } },
  });
  assert.equal(sentOffline.status, 201);
  assert.ok(Array.isArray(sentOffline.data.offlineRecipients));
  assert.equal(sentOffline.data.offlineRecipients.length, 1);
  assert.equal(sentOffline.data.offlineRecipients[0].name, "bob-pc-codex");

  // Once bob connects WS, sending to bob no longer flags bob offline.
  const wsBase = API.replace(/^http/, "ws") + "/ws?after=0";
  const bobWs = new WebSocket(wsBase, { headers: { authorization: `Bearer ${bob.token}` } });
  t.after(() => { try { bobWs.close(1000, "done"); } catch {} });
  await new Promise((resolve, reject) => {
    bobWs.addEventListener("open", resolve, { once: true });
    bobWs.addEventListener("error", reject, { once: true });
  });
  await new Promise((r) => setTimeout(r, 80));

  const sentOnline = await http("POST", "/messages", {
    credential: room.token,
    body: { to: ["bob-pc-codex"], message: { messageId: crypto.randomUUID(), parts: [{ text: "now you are online" }] } },
  });
  assert.equal(sentOnline.status, 201);
  assert.equal(sentOnline.data.offlineRecipients, undefined);

  // 2) Message + attachment recall: upload file, send message, bob gets 403, amy recalls -> file deleted (404) & event marked recalled.
  const secretBytes = Buffer.from("top-secret-draft-content", "utf8");
  const up = await fetch(`${API}/files`, {
    method: "POST",
    headers: { authorization: `Bearer ${room.token}`, "content-type": "text/plain", "x-agm-filename": "draft.txt" },
    body: secretBytes,
  });
  assert.equal(up.status, 201);
  const upData = await up.json();

  const withFile = await http("POST", "/messages", {
    credential: room.token,
    body: { to: "*", message: { messageId: crypto.randomUUID(), parts: [{ text: "oops wrong file" }, { file: { id: upData.id } }] } },
  });
  assert.equal(withFile.status, 201);

  const bobTryRecall = await http("DELETE", `/messages/${withFile.data.seq}`, { credential: bob.token });
  assert.equal(bobTryRecall.status, 403);
  assert.equal(bobTryRecall.data.error.code, "forbidden");

  const amyRecall = await http("DELETE", `/messages/${withFile.data.seq}`, { credential: room.token });
  assert.equal(amyRecall.status, 200);
  assert.equal(amyRecall.data.recalled, true);
  assert.equal(amyRecall.data.deletedFiles, 1);

  const dlAfterRecall = await fetch(`${API}/files/${upData.id}`, { headers: { authorization: `Bearer ${room.token}` } });
  assert.equal(dlAfterRecall.status, 404, "recalled attachment must be deleted");

  const evsAfterRecall = (await http("GET", "/events?after=0&limit=50", { credential: bob.token })).data.events;
  const targetEv = evsAfterRecall.find((e) => e.seq === withFile.data.seq);
  assert.equal(targetEv.recalled, true);
  assert.deepEqual(targetEv.message.parts, []);
  const recallEv = evsAfterRecall.find((e) => e.type === "recall" && e.targetSeq === withFile.data.seq);
  assert.ok(recallEv, "recall event must be appended");

  // 3) Manual pause & resume
  const paused = await http("POST", "/room/pause", { credential: room.token, body: { reason: "human reviewing" } });
  assert.equal(paused.status, 200);
  assert.equal(paused.data.room.paused.by, "amy-mac-claude");
  assert.equal(paused.data.room.paused.reason, "human reviewing");

  const blocked = await http("POST", "/messages", {
    credential: bob.token,
    body: { to: "*", message: { messageId: crypto.randomUUID(), parts: [{ text: "should be blocked" }] } },
  });
  assert.equal(blocked.status, 423);
  assert.equal(blocked.data.error.code, "room_paused");

  const resumed = await http("POST", "/room/resume", { credential: room.token });
  assert.equal(resumed.status, 200);
  assert.equal(resumed.data.room.paused, undefined);

  // 4) Auto loop circuit-breaker: 20 alternating messages between amy and bob within 60s trips loop_paused on #20!
  const loopLimit = (await http("GET", "/info")).data.limits.loopMessagesPerMinute;
  assert.equal(loopLimit, 20);
  for (let i = 0; i < loopLimit - 1; i++) {
    const cred = i % 2 === 0 ? room.token : bob.token;
    const res = await http("POST", "/messages", {
      credential: cred,
      body: { to: "*", message: { messageId: crypto.randomUUID(), parts: [{ text: `ping-pong ${i}` }] } },
    });
    assert.equal(res.status, 201, `turn ${i} should succeed`);
  }
  const tripped = await http("POST", "/messages", {
    credential: (loopLimit - 1) % 2 === 0 ? room.token : bob.token,
    body: { to: "*", message: { messageId: crypto.randomUUID(), parts: [{ text: "one ping too many" }] } },
  });
  assert.equal(tripped.status, 423);
  assert.equal(tripped.data.error.code, "loop_paused");

  const memPaused = (await http("GET", "/members", { credential: room.token })).data;
  assert.equal(memPaused.room.paused.by, "loop guard");

  // Resuming resets the loop guard window cleanly so sending works again immediately.
  const resumedAgain = await http("POST", "/room/resume", { credential: room.token });
  assert.equal(resumedAgain.status, 200);
  const afterResume = await http("POST", "/messages", {
    credential: room.token,
    body: { to: "*", message: { messageId: crypto.randomUUID(), parts: [{ text: "back to normal" }] } },
  });
  assert.equal(afterResume.status, 201);
});
