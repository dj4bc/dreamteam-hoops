// End-to-end test of the trading API against a running server.
// Usage: node test/e2e.mjs http://localhost:8799
const BASE = process.argv[2] || "http://localhost:8799";
let failures = 0;
const ok = (cond, msg) => { console.log((cond ? "  ✓ " : "  ✗ ") + msg); if (!cond) failures++; };

async function call(token, method, path, body) {
	const r = await fetch(BASE + path, {
		method,
		headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) },
		body: body ? JSON.stringify(body) : undefined,
	});
	return { status: r.status, data: await r.json().catch(() => null) };
}

const card = (uid, name, tier, ovr, pos = "PG") => ({ uid, name, team: "LAL", pos, tier, ovr });
const suffix = Date.now().toString(36).slice(-4);

console.log("Register");
const bad = await call(null, "POST", "/register", { nickname: "x" });
ok(bad.status === 400, "rejects too-short nickname");
const rude = await call(null, "POST", "/register", { nickname: "big sh1t shit" });
ok(rude.status === 400, "rejects rude nickname");
const A = (await call(null, "POST", "/register", { nickname: "Ollie " + suffix })).data;
const B = (await call(null, "POST", "/register", { nickname: "Sam " + suffix })).data;
ok(A.token && /^HOOP-[A-Z2-9]{6}$/.test(A.friendCode), "player A gets token + friend code " + A.friendCode);
ok(B.token && B.friendCode !== A.friendCode, "player B gets a different code " + B.friendCode);
ok((await call("nope", "GET", "/me")).status === 401, "bad token is rejected");

console.log("Showcase");
const aCards = [card("a1", "Michael Jordan", "GOAT", 102, "SG"), card("a2", "Max Strus", "Bronze", 72, "SF")];
const bCards = [card("b1", "Stephen Curry", "Invincible", 101), card("b2", "Al Horford", "Silver", 74, "C")];
ok((await call(A.token, "PUT", "/me/showcase", { cards: aCards, lineupOvr: 90 })).status === 200, "A shares cards");
ok((await call(B.token, "PUT", "/me/showcase", { cards: bCards, lineupOvr: 88 })).status === 200, "B shares cards");
ok((await call(A.token, "PUT", "/me/showcase", { cards: [{ uid: "z", name: "Fake", tier: "Mega", ovr: 999, pos: "PG" }] })).status === 400, "rejects fake card");

console.log("Friends");
ok((await call(A.token, "GET", `/friends/${B.friendCode}/cards`)).status === 404, "can't view a stranger's cards");
ok((await call(A.token, "POST", "/friends/requests", { code: A.friendCode })).status === 400, "can't friend yourself");
ok((await call(A.token, "POST", "/friends/requests", { code: "HOOP-ZZZZZZ" })).status === 404, "unknown code is rejected");
const req = await call(A.token, "POST", "/friends/requests", { code: B.friendCode.toLowerCase().replace("-", " ") });
ok(req.status === 200 && req.data.status === "requested", "A sends request (code typed messily)");
let bMe = (await call(B.token, "GET", "/me")).data;
ok(bMe.requests.incoming.length === 1 && bMe.requests.incoming[0].nickname.startsWith("Ollie"), "B sees incoming request from A");
ok((await call(A.token, "POST", `/friends/requests/${bMe.requests.incoming[0].id}/accept`)).status === 403, "A can't accept own request");
ok((await call(B.token, "POST", `/friends/requests/${bMe.requests.incoming[0].id}/accept`)).status === 200, "B accepts");
let aMe = (await call(A.token, "GET", "/me")).data;
ok(aMe.friends.length === 1 && aMe.friends[0].code === B.friendCode && aMe.friends[0].cardCount === 2, "A's friends list shows B with 2 cards");
const bView = await call(A.token, "GET", `/friends/${B.friendCode}/cards`);
ok(bView.status === 200 && bView.data.cards.length === 2, "A can now browse B's cards");

console.log("Trade: offer + decline returns escrow");
let t = await call(A.token, "POST", "/trades", { to: B.friendCode, giveCards: [aCards[1]], giveMt: 500, wantUids: ["b2"], wantMt: 0 });
ok(t.status === 201, "A offers Strus + 500 MT for Horford");
ok((await call(A.token, "POST", "/trades", { to: B.friendCode, giveCards: [aCards[1]], wantUids: ["b1"] })).status === 409, "same card can't be offered twice");
ok((await call(A.token, "POST", "/trades", { to: B.friendCode, giveCards: [aCards[0]], wantUids: ["nope"] })).status === 409, "can't ask for a card B doesn't have");
ok((await call(A.token, "POST", `/trades/${t.data.id}/accept`)).status === 403, "sender can't accept own trade");
ok((await call(B.token, "POST", `/trades/${t.data.id}/decline`)).status === 200, "B declines");
ok((await call(B.token, "POST", `/trades/${t.data.id}/accept`)).status === 409, "can't accept after declining");
aMe = (await call(A.token, "GET", "/me")).data;
const back = aMe.deliveries.find((d) => d.tradeId === t.data.id);
ok(back && back.cards[0].uid === "a2" && back.mt === 500 && back.reason === "trade_declined", "A gets Strus + 500 MT back as a delivery");
await call(A.token, "POST", "/deliveries/claim", { ids: [back.id] });
aMe = (await call(A.token, "GET", "/me")).data;
ok(aMe.deliveries.length === 0, "claimed delivery disappears");

console.log("Trade: accept swaps both sides, only once");
t = await call(A.token, "POST", "/trades", { to: B.friendCode, giveCards: [aCards[0]], giveMt: 0, wantUids: ["b1"], wantMt: 1000 });
ok(t.status === 201, "A offers Jordan for Curry + 1000 MT");
bMe = (await call(B.token, "GET", "/me")).data;
ok(bMe.trades.incoming.length === 1 && bMe.trades.incoming[0].wantCards[0].name === "Stephen Curry", "B sees the offer with the wanted card");
const [r1, r2] = await Promise.all([
	call(B.token, "POST", `/trades/${t.data.id}/accept`),
	call(B.token, "POST", `/trades/${t.data.id}/accept`),
]);
ok([r1.status, r2.status].sort().join() === "200,409", "double-click accept only counts once (" + r1.status + "," + r2.status + ")");
aMe = (await call(A.token, "GET", "/me")).data;
bMe = (await call(B.token, "GET", "/me")).data;
const aGot = aMe.deliveries.filter((d) => d.tradeId === t.data.id);
const bGot = bMe.deliveries.filter((d) => d.tradeId === t.data.id);
ok(aGot.length === 1 && aGot[0].cards[0].name === "Stephen Curry" && aGot[0].mt === 1000, "A receives Curry + 1000 MT");
ok(bGot.length === 1 && bGot[0].cards[0].name === "Michael Jordan", "B receives Jordan");
ok(aMe.trades.recent[0].status === "accepted", "trade shows as accepted in history");

console.log("Remove friend cancels pending trades");
t = await call(B.token, "POST", "/trades", { to: A.friendCode, giveCards: [bCards[1]], wantUids: [] });
ok(t.status === 201, "B offers Horford as a gift");
ok((await call(A.token, "DELETE", `/friends/${B.friendCode}`)).status === 200, "A removes B");
bMe = (await call(B.token, "GET", "/me")).data;
ok(bMe.friends.length === 0 && bMe.deliveries.some((d) => d.tradeId === t.data.id && d.reason === "trade_cancelled"), "B is unfriended and gets Horford back");
ok((await call(A.token, "POST", "/trades", { to: B.friendCode, giveCards: [aCards[1]] })).status === 404, "can't trade with ex-friend");

console.log(failures ? `\n${failures} FAILED` : "\nAll passed");
process.exit(failures ? 1 : 0);
