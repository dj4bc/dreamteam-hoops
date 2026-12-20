// DreamTeam Hoops API
// Friend codes, friends list and card trading between friends.
//
// "Option A" (trust friends): each player's collection lives in their own
// browser. The server knows players, friendships, a showcase copy of each
// player's cards, and holds traded cards in escrow until the trade finishes.
// Cards and MT that need to land in a player's browser are queued as
// "deliveries", which the game picks up, adds to the save, then confirms.

import { env } from "cloudflare:workers";

// ---------- constants ----------

const TIERS = new Set([
	"Bronze", "Silver", "Gold", "Amethyst", "Diamond", "Pink Diamond",
	"Galaxy Opal", "Dark Matter", "100 OVR", "Invincible", "GOAT",
	"Holiday", // Christmas Day bonus cards
]);
const POSITIONS = new Set(["PG", "SG", "SF", "PF", "C"]);
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no I, L, O, 0, 1
const MAX_SHOWCASE = 3000;
const MAX_TRADE_CARDS = 8;
const MAX_TRADE_MT = 50_000_000;
const MAX_PENDING_OUT = 10;
const MAX_FRIENDS = 100;
const SIGNUPS_PER_IP_PER_HOUR = 5;
const BLOCKED_WORDS = ["fuck", "shit", "cunt", "bitch", "nigg", "fag", "dick", "pussy", "slut", "whore", "rape", "nazi", "porn", "sex"];

// ---------- helpers ----------

class HttpError extends Error {
	constructor(public status: number, message: string) {
		super(message);
	}
}

const CORS = {
	"Access-Control-Allow-Origin": "*",
	"Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
	"Access-Control-Allow-Headers": "Authorization, Content-Type",
	"Access-Control-Max-Age": "86400",
};

function json(data: unknown, status = 200): Response {
	return new Response(JSON.stringify(data), {
		status,
		headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS },
	});
}

const now = () => Date.now();

function randomString(len: number, alphabet = CODE_ALPHABET): string {
	const bytes = crypto.getRandomValues(new Uint8Array(len));
	let out = "";
	for (const b of bytes) out += alphabet[b % alphabet.length];
	return out;
}

function newToken(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(32));
	return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sha256(text: string): Promise<string> {
	const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function normaliseCode(input: unknown): string {
	if (typeof input !== "string") throw new HttpError(400, "Enter a friend code.");
	let c = input.toUpperCase().replace(/[^A-Z0-9]/g, "");
	if (c.startsWith("HOOP")) c = c.slice(4);
	if (c.length !== 6) throw new HttpError(400, "Friend codes look like HOOP-AB12CD.");
	return "HOOP-" + c;
}

function cleanNickname(input: unknown): string {
	if (typeof input !== "string") throw new HttpError(400, "Pick a nickname.");
	const n = input.trim().replace(/\s+/g, " ");
	if (n.length < 3 || n.length > 16) throw new HttpError(400, "Nicknames must be 3 to 16 characters.");
	if (!/^[A-Za-z0-9 _-]+$/.test(n)) throw new HttpError(400, "Use letters, numbers, spaces, - or _ only.");
	const squashed = n.toLowerCase().replace(/[^a-z]/g, "");
	if (BLOCKED_WORDS.some((w) => squashed.includes(w))) throw new HttpError(400, "Please pick a different nickname.");
	return n;
}

type Card = { uid: string; name: string; team: string; pos: string; tier: string; ovr: number };

function cleanCard(c: any): Card {
	if (!c || typeof c !== "object") throw new HttpError(400, "Bad card data.");
	const card: Card = {
		uid: String(c.uid ?? "").slice(0, 40),
		name: String(c.name ?? "").slice(0, 40),
		team: String(c.team ?? "").slice(0, 4),
		pos: String(c.pos ?? ""),
		tier: String(c.tier ?? ""),
		ovr: Number(c.ovr),
	};
	if (!card.uid || !card.name || !POSITIONS.has(card.pos) || !TIERS.has(card.tier) ||
		!Number.isInteger(card.ovr) || card.ovr < 50 || card.ovr > 102) {
		throw new HttpError(400, "Bad card data.");
	}
	return card;
}

function cleanMt(v: unknown): number {
	const n = v === undefined || v === null || v === "" ? 0 : Number(v);
	if (!Number.isInteger(n) || n < 0 || n > MAX_TRADE_MT) throw new HttpError(400, "Bad MT amount.");
	return n;
}

async function body(req: Request): Promise<any> {
	try {
		return await req.json();
	} catch {
		return {};
	}
}

// ---------- data access ----------

type Player = { id: string; friend_code: string; nickname: string; lineup_ovr: number; last_seen: number; showcase: string };

async function auth(req: Request): Promise<Player> {
	const h = req.headers.get("Authorization") || "";
	const token = h.startsWith("Bearer ") ? h.slice(7).trim() : "";
	if (!token) throw new HttpError(401, "Not signed in.");
	const p = await env.DB.prepare(
		"SELECT id, friend_code, nickname, lineup_ovr, last_seen, showcase FROM players WHERE token_hash = ?",
	).bind(await sha256(token)).first<Player>();
	if (!p) throw new HttpError(401, "Unknown player. Your online profile may have been reset.");
	return p;
}

async function playerByCode(code: string): Promise<Player | null> {
	return env.DB.prepare(
		"SELECT id, friend_code, nickname, lineup_ovr, last_seen, showcase FROM players WHERE friend_code = ?",
	).bind(code).first<Player>();
}

async function areFriends(a: string, b: string): Promise<boolean> {
	const r = await env.DB.prepare("SELECT 1 FROM friendships WHERE player_id = ? AND friend_id = ?").bind(a, b).first();
	return !!r;
}

// Runs a status change on a pending trade and queues deliveries in one transaction.
// The deliveries are only inserted if this call is the one that moved the trade
// out of "pending", so double clicks or races can't duplicate cards.
async function finishTrade(
	tradeId: string,
	whoCol: "from_id" | "to_id",
	whoId: string,
	newStatus: "accepted" | "declined" | "cancelled",
): Promise<boolean> {
	const lock = "locking:" + crypto.randomUUID();
	const t = now();
	const stmts = [
		env.DB.prepare(`UPDATE trades SET status = ?, updated_at = ? WHERE id = ? AND status = 'pending' AND ${whoCol} = ?`)
			.bind(lock, t, tradeId, whoId),
	];
	if (newStatus === "accepted") {
		// Sender receives what they asked for; recipient receives what was offered.
		stmts.push(
			env.DB.prepare(`INSERT INTO deliveries (id, player_id, cards, mt, reason, trade_id, created_at)
				SELECT ?, from_id, want_cards, want_mt, 'trade_accepted', id, ? FROM trades WHERE id = ? AND status = ?`)
				.bind(crypto.randomUUID(), t, tradeId, lock),
			env.DB.prepare(`INSERT INTO deliveries (id, player_id, cards, mt, reason, trade_id, created_at)
				SELECT ?, to_id, give_cards, give_mt, 'trade_received', id, ? FROM trades WHERE id = ? AND status = ?`)
				.bind(crypto.randomUUID(), t, tradeId, lock),
		);
	} else {
		// Escrowed cards and MT go back to the sender.
		stmts.push(
			env.DB.prepare(`INSERT INTO deliveries (id, player_id, cards, mt, reason, trade_id, created_at)
				SELECT ?, from_id, give_cards, give_mt, ?, id, ? FROM trades WHERE id = ? AND status = ?`)
				.bind(crypto.randomUUID(), "trade_" + newStatus, t, tradeId, lock),
		);
	}
	stmts.push(env.DB.prepare("UPDATE trades SET status = ? WHERE id = ? AND status = ?").bind(newStatus, tradeId, lock));
	const results = await env.DB.batch(stmts);
	return (results[0].meta.changes ?? 0) === 1;
}

function tradeView(t: any) {
	return {
		id: t.id,
		from: { code: t.from_code, nickname: t.from_nick },
		to: { code: t.to_code, nickname: t.to_nick },
		giveCards: JSON.parse(t.give_cards),
		giveMt: t.give_mt,
		wantCards: JSON.parse(t.want_cards),
		wantMt: t.want_mt,
		status: t.status,
		createdAt: t.created_at,
		updatedAt: t.updated_at,
	};
}

const TRADE_SELECT = `SELECT t.*, f.friend_code AS from_code, f.nickname AS from_nick, r.friend_code AS to_code, r.nickname AS to_nick
	FROM trades t JOIN players f ON f.id = t.from_id JOIN players r ON r.id = t.to_id`;

// ---------- handlers ----------

async function register(req: Request): Promise<Response> {
	const { nickname } = await body(req);
	const nick = cleanNickname(nickname);

	const ipHash = await sha256("ip:" + (req.headers.get("CF-Connecting-IP") || "unknown"));
	const hourAgo = now() - 3600_000;
	const recent = await env.DB.prepare("SELECT COUNT(*) AS n FROM signups WHERE ip_hash = ? AND created_at > ?")
		.bind(ipHash, hourAgo).first<{ n: number }>();
	if ((recent?.n ?? 0) >= SIGNUPS_PER_IP_PER_HOUR) throw new HttpError(429, "Too many new players from here. Try again later.");

	const token = newToken();
	const tokenHash = await sha256(token);
	const id = crypto.randomUUID();
	for (let attempt = 0; attempt < 5; attempt++) {
		const code = "HOOP-" + randomString(6);
		try {
			await env.DB.batch([
				env.DB.prepare(`INSERT INTO players (id, friend_code, nickname, token_hash, created_at, last_seen)
					VALUES (?, ?, ?, ?, ?, ?)`).bind(id, code, nick, tokenHash, now(), now()),
				env.DB.prepare("INSERT INTO signups (ip_hash, created_at) VALUES (?, ?)").bind(ipHash, now()),
				env.DB.prepare("DELETE FROM signups WHERE created_at < ?").bind(hourAgo),
			]);
			return json({ token, friendCode: code, nickname: nick }, 201);
		} catch (e: any) {
			if (!String(e?.message).includes("UNIQUE")) throw e;
		}
	}
	throw new HttpError(500, "Couldn't create a friend code. Try again.");
}

async function getMe(me: Player): Promise<Response> {
	await env.DB.prepare("UPDATE players SET last_seen = ? WHERE id = ?").bind(now(), me.id).run();
	const [friends, incoming, outgoing, tradesIn, tradesOut, recent, deliveries] = await env.DB.batch([
		env.DB.prepare(`SELECT p.friend_code AS code, p.nickname, p.lineup_ovr AS lineupOvr, p.last_seen AS lastSeen,
			json_array_length(p.showcase) AS cardCount
			FROM friendships f JOIN players p ON p.id = f.friend_id WHERE f.player_id = ? ORDER BY p.nickname COLLATE NOCASE`).bind(me.id),
		env.DB.prepare(`SELECT r.id, p.friend_code AS code, p.nickname FROM friend_requests r JOIN players p ON p.id = r.from_id
			WHERE r.to_id = ? ORDER BY r.created_at DESC`).bind(me.id),
		env.DB.prepare(`SELECT r.id, p.friend_code AS code, p.nickname FROM friend_requests r JOIN players p ON p.id = r.to_id
			WHERE r.from_id = ? ORDER BY r.created_at DESC`).bind(me.id),
		env.DB.prepare(`${TRADE_SELECT} WHERE t.to_id = ? AND t.status = 'pending' ORDER BY t.created_at DESC`).bind(me.id),
		env.DB.prepare(`${TRADE_SELECT} WHERE t.from_id = ? AND t.status = 'pending' ORDER BY t.created_at DESC`).bind(me.id),
		env.DB.prepare(`${TRADE_SELECT} WHERE (t.from_id = ? OR t.to_id = ?) AND t.status IN ('accepted','declined','cancelled')
			ORDER BY t.updated_at DESC LIMIT 10`).bind(me.id, me.id),
		env.DB.prepare(`SELECT id, cards, mt, reason, trade_id AS tradeId FROM deliveries
			WHERE player_id = ? AND claimed_at IS NULL ORDER BY created_at`).bind(me.id),
	]);
	return json({
		me: { nickname: me.nickname, friendCode: me.friend_code },
		friends: friends.results,
		requests: { incoming: incoming.results, outgoing: outgoing.results },
		trades: {
			incoming: tradesIn.results.map(tradeView),
			outgoing: tradesOut.results.map(tradeView),
			recent: recent.results.map(tradeView),
		},
		deliveries: deliveries.results.map((d: any) => ({ ...d, cards: JSON.parse(d.cards) })),
	});
}

async function setNickname(req: Request, me: Player): Promise<Response> {
	const nick = cleanNickname((await body(req)).nickname);
	await env.DB.prepare("UPDATE players SET nickname = ? WHERE id = ?").bind(nick, me.id).run();
	return json({ nickname: nick });
}

async function putShowcase(req: Request, me: Player): Promise<Response> {
	const b = await body(req);
	if (!Array.isArray(b.cards)) throw new HttpError(400, "Bad card list.");
	if (b.cards.length > MAX_SHOWCASE) throw new HttpError(400, "Too many cards to share.");
	const cards = b.cards.map(cleanCard);
	const ovr = Math.max(0, Math.min(102, Math.round(Number(b.lineupOvr) || 0)));
	await env.DB.prepare("UPDATE players SET showcase = ?, lineup_ovr = ?, last_seen = ? WHERE id = ?")
		.bind(JSON.stringify(cards), ovr, now(), me.id).run();
	return json({ ok: true, count: cards.length });
}

async function friendCards(code: string, me: Player): Promise<Response> {
	const f = await playerByCode(normaliseCode(code));
	if (!f || !(await areFriends(me.id, f.id))) throw new HttpError(404, "That player isn't on your friends list.");
	return json({ code: f.friend_code, nickname: f.nickname, cards: JSON.parse(f.showcase) });
}

async function sendFriendRequest(req: Request, me: Player): Promise<Response> {
	const code = normaliseCode((await body(req)).code);
	if (code === me.friend_code) throw new HttpError(400, "That's your own friend code!");
	const other = await playerByCode(code);
	if (!other) throw new HttpError(404, "No player has that friend code. Check it and try again.");
	if (await areFriends(me.id, other.id)) throw new HttpError(409, `You're already friends with ${other.nickname}.`);

	const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM friendships WHERE player_id = ?").bind(me.id).first<{ n: number }>();
	if ((count?.n ?? 0) >= MAX_FRIENDS) throw new HttpError(400, "Your friends list is full.");

	// If they already asked us, accept straight away.
	const reverse = await env.DB.prepare("SELECT id FROM friend_requests WHERE from_id = ? AND to_id = ?")
		.bind(other.id, me.id).first<{ id: string }>();
	if (reverse) {
		await makeFriends(me.id, other.id);
		return json({ status: "friends", nickname: other.nickname, code: other.friend_code });
	}
	await env.DB.prepare("INSERT OR IGNORE INTO friend_requests (id, from_id, to_id, created_at) VALUES (?, ?, ?, ?)")
		.bind(crypto.randomUUID(), me.id, other.id, now()).run();
	return json({ status: "requested", nickname: other.nickname, code: other.friend_code });
}

async function makeFriends(a: string, b: string) {
	const t = now();
	await env.DB.batch([
		env.DB.prepare("INSERT OR IGNORE INTO friendships (player_id, friend_id, created_at) VALUES (?, ?, ?)").bind(a, b, t),
		env.DB.prepare("INSERT OR IGNORE INTO friendships (player_id, friend_id, created_at) VALUES (?, ?, ?)").bind(b, a, t),
		env.DB.prepare("DELETE FROM friend_requests WHERE (from_id = ? AND to_id = ?) OR (from_id = ? AND to_id = ?)").bind(a, b, b, a),
	]);
}

async function answerFriendRequest(id: string, accept: boolean, me: Player): Promise<Response> {
	const r = await env.DB.prepare("SELECT from_id, to_id FROM friend_requests WHERE id = ?").bind(id).first<{ from_id: string; to_id: string }>();
	if (!r || (r.to_id !== me.id && r.from_id !== me.id)) throw new HttpError(404, "Friend request not found.");
	if (accept) {
		if (r.to_id !== me.id) throw new HttpError(403, "Only the player who was asked can accept.");
		await makeFriends(r.from_id, r.to_id);
	} else {
		// Recipient declines, or sender cancels.
		await env.DB.prepare("DELETE FROM friend_requests WHERE id = ?").bind(id).run();
	}
	return json({ ok: true });
}

async function removeFriend(code: string, me: Player): Promise<Response> {
	const f = await playerByCode(normaliseCode(code));
	if (!f) throw new HttpError(404, "Player not found.");
	// Cancel pending trades between the two, returning escrowed items.
	const pending = await env.DB.prepare(
		"SELECT id, from_id FROM trades WHERE status = 'pending' AND ((from_id = ? AND to_id = ?) OR (from_id = ? AND to_id = ?))",
	).bind(me.id, f.id, f.id, me.id).all<{ id: string; from_id: string }>();
	for (const t of pending.results) await finishTrade(t.id, "from_id", t.from_id, "cancelled");
	await env.DB.batch([
		env.DB.prepare("DELETE FROM friendships WHERE (player_id = ? AND friend_id = ?) OR (player_id = ? AND friend_id = ?)")
			.bind(me.id, f.id, f.id, me.id),
	]);
	return json({ ok: true });
}

async function createTrade(req: Request, me: Player): Promise<Response> {
	const b = await body(req);
	const other = await playerByCode(normaliseCode(b.to));
	if (!other || !(await areFriends(me.id, other.id))) throw new HttpError(404, "You can only trade with friends.");

	const giveCards: Card[] = Array.isArray(b.giveCards) ? b.giveCards.map(cleanCard) : [];
	const wantUids: string[] = Array.isArray(b.wantUids) ? b.wantUids.map((u: unknown) => String(u)) : [];
	const giveMt = cleanMt(b.giveMt);
	const wantMt = cleanMt(b.wantMt);
	if (giveCards.length > MAX_TRADE_CARDS || wantUids.length > MAX_TRADE_CARDS) {
		throw new HttpError(400, `Up to ${MAX_TRADE_CARDS} cards on each side of a trade.`);
	}
	if (new Set(giveCards.map((c) => c.uid)).size !== giveCards.length || new Set(wantUids).size !== wantUids.length) {
		throw new HttpError(400, "The same card is in the trade twice.");
	}
	if (!giveCards.length && !giveMt && !wantUids.length && !wantMt) throw new HttpError(400, "Add something to the trade.");
	if (!giveCards.length && !giveMt) throw new HttpError(400, "Offer at least one card or some MT.");

	// Wanted cards must be in the friend's shared collection right now.
	const theirCards: Card[] = JSON.parse(other.showcase);
	const byUid = new Map(theirCards.map((c) => [c.uid, c]));
	const wantCards = wantUids.map((u) => {
		const c = byUid.get(u);
		if (!c) throw new HttpError(409, `${other.nickname} doesn't have one of those cards any more. Refresh and try again.`);
		return c;
	});

	// Cards already offered in another pending trade can't be offered again.
	const mine = await env.DB.prepare("SELECT give_cards FROM trades WHERE from_id = ? AND status = 'pending'")
		.bind(me.id).all<{ give_cards: string }>();
	if (mine.results.length >= MAX_PENDING_OUT) throw new HttpError(400, "You have too many trades waiting. Cancel one first.");
	const alreadyOffered = new Set(mine.results.flatMap((r) => (JSON.parse(r.give_cards) as Card[]).map((c) => c.uid)));
	if (giveCards.some((c) => alreadyOffered.has(c.uid))) throw new HttpError(409, "One of those cards is already in another trade.");

	const id = crypto.randomUUID();
	const t = now();
	await env.DB.prepare(`INSERT INTO trades (id, from_id, to_id, give_cards, give_mt, want_cards, want_mt, status, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`)
		.bind(id, me.id, other.id, JSON.stringify(giveCards), giveMt, JSON.stringify(wantCards), wantMt, t, t).run();
	return json({ id, status: "pending" }, 201);
}

async function actOnTrade(id: string, action: string, me: Player): Promise<Response> {
	const t = await env.DB.prepare("SELECT from_id, to_id, status FROM trades WHERE id = ?").bind(id)
		.first<{ from_id: string; to_id: string; status: string }>();
	if (!t || (t.from_id !== me.id && t.to_id !== me.id)) throw new HttpError(404, "Trade not found.");
	if (t.status !== "pending") throw new HttpError(409, `This trade was already ${t.status}.`);

	let ok = false;
	if (action === "accept" || action === "decline") {
		if (t.to_id !== me.id) throw new HttpError(403, "Only the player receiving the offer can do that.");
		ok = await finishTrade(id, "to_id", me.id, action === "accept" ? "accepted" : "declined");
	} else if (action === "cancel") {
		if (t.from_id !== me.id) throw new HttpError(403, "Only the player who sent the offer can cancel it.");
		ok = await finishTrade(id, "from_id", me.id, "cancelled");
	} else {
		throw new HttpError(404, "Unknown action.");
	}
	if (!ok) throw new HttpError(409, "This trade has already been finished.");
	return json({ ok: true, status: action === "accept" ? "accepted" : action === "decline" ? "declined" : "cancelled" });
}

async function claim(ids: string[], me: Player): Promise<Response> {
	const clean = ids.map(String).slice(0, 100);
	if (clean.length) {
		await env.DB.batch(clean.map((id) =>
			env.DB.prepare("UPDATE deliveries SET claimed_at = ? WHERE id = ? AND player_id = ? AND claimed_at IS NULL")
				.bind(now(), id, me.id),
		));
	}
	return json({ ok: true });
}

// ---------- router ----------

async function route(req: Request): Promise<Response> {
	const url = new URL(req.url);
	const path = url.pathname.replace(/\/+$/, "") || "/";
	const m = req.method;

	if (m === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
	if (path === "/" && m === "GET") return json({ name: "DreamTeam Hoops API", ok: true });
	if (path === "/register" && m === "POST") return register(req);

	const me = await auth(req);
	let mm: RegExpMatchArray | null;

	if (path === "/me" && m === "GET") return getMe(me);
	if (path === "/me/nickname" && m === "PUT") return setNickname(req, me);
	if (path === "/me/showcase" && m === "PUT") return putShowcase(req, me);
	if (path === "/friends/requests" && m === "POST") return sendFriendRequest(req, me);
	if ((mm = path.match(/^\/friends\/requests\/([\w-]+)\/(accept|decline)$/)) && m === "POST") {
		return answerFriendRequest(mm[1], mm[2] === "accept", me);
	}
	if ((mm = path.match(/^\/friends\/([\w-]+)\/cards$/)) && m === "GET") return friendCards(mm[1], me);
	if ((mm = path.match(/^\/friends\/([\w-]+)$/)) && m === "DELETE") return removeFriend(mm[1], me);
	if (path === "/trades" && m === "POST") return createTrade(req, me);
	if ((mm = path.match(/^\/trades\/([\w-]+)\/(accept|decline|cancel)$/)) && m === "POST") return actOnTrade(mm[1], mm[2], me);
	if (path === "/deliveries/claim" && m === "POST") {
		const b = await body(req);
		return claim(Array.isArray(b.ids) ? b.ids : [], me);
	}
	throw new HttpError(404, "Not found.");
}

export default {
	async fetch(req: Request): Promise<Response> {
		try {
			return await route(req);
		} catch (e: any) {
			if (e instanceof HttpError) return json({ error: e.message }, e.status);
			console.error(e);
			return json({ error: "Something went wrong on the server." }, 500);
		}
	},
} satisfies ExportedHandler;
