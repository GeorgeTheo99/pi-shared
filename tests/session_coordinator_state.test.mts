import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import type { PeerPresence, ResponseRequestBinding } from "../extensions/_shared/coordinator-state.ts";
import { withInterprocessLock } from "../extensions/_shared/file-lock.ts";

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-coordinator-test-"));
process.env.PI_SESSION_COORDINATOR_DIR = stateDir;
const coordinator = await import("../extensions/_shared/coordinator-state.ts");
after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

function git(cwd: string, args: string[]) {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function presence(overrides: Partial<PeerPresence> = {}): PeerPresence {
	const now = Date.now();
	return {
		version: 1,
		roomId: `cwd-${"a".repeat(32)}`,
		runtimeId: crypto.randomUUID(),
		pid: process.pid,
		sessionId: crypto.randomUUID(),
		cwd: process.cwd(),
		worktreeRoot: process.cwd(),
		activity: "idle",
		status: "Idle",
		startedAt: now,
		heartbeatAt: now,
		leaseExpiresAt: now + 20_000,
		capabilities: ["messages"],
		protocolVersion: 2,
		...overrides,
	};
}

test("repository identity groups linked worktrees while preserving worktree paths", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-peer-repo-"));
	const linked = `${root}-linked`;
	const symlink = `${root}-symlink`;
	try {
		git(root, ["init", "-b", "main"]);
		git(root, ["config", "user.email", "pi@example.invalid"]);
		git(root, ["config", "user.name", "Pi Test"]);
		fs.writeFileSync(path.join(root, "README.md"), "test\n");
		git(root, ["add", "README.md"]);
		git(root, ["commit", "-m", "initial"]);
		git(root, ["worktree", "add", "-b", "peer", linked]);
		fs.symlinkSync(root, symlink);

		const mainScope = coordinator.discoverRepository(root);
		const linkedScope = coordinator.discoverRepository(linked);
		const symlinkScope = coordinator.discoverRepository(symlink);
		assert.equal(mainScope.kind, "git");
		assert.equal(mainScope.roomId, linkedScope.roomId);
		assert.equal(mainScope.roomId, symlinkScope.roomId);
		assert.notEqual(mainScope.worktreeRoot, linkedScope.worktreeRoot);
		assert.equal(mainScope.branch, "main");
		assert.equal(linkedScope.branch, "peer");
		fs.writeFileSync(path.join(root, "README.md"), "modified tracked file\n");
		fs.writeFileSync(path.join(root, "changed.txt"), "workspace evidence\n");
		assert.deepEqual(coordinator.discoverRepository(root).workspaceChanges, ["README.md", "changed.txt"]);
	} finally {
		try {
			git(root, ["worktree", "remove", "--force", linked]);
		} catch {}
		try {
			fs.unlinkSync(symlink);
		} catch {}
		fs.rmSync(linked, { recursive: true, force: true });
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("presence lists only fresh live peers and excludes the caller", async () => {
	const roomId = `cwd-${"b".repeat(32)}`;
	const self = presence({ roomId });
	const live = presence({ roomId, sessionName: "Live peer", activity: "busy", status: "Running tests" });
	const expired = presence({ roomId, leaseExpiresAt: Date.now() - 1 });
	const dead = presence({ roomId, pid: 99_999_999 });
	await Promise.all([self, live, expired, dead].map(coordinator.writePresence));

	const peers = coordinator.listActivePeers(roomId, self.runtimeId);
	assert.deepEqual(peers.map((peer) => peer.runtimeId), [live.runtimeId]);
	assert.equal(peers[0].status, "Running tests");
});

test("machine-wide presence discovery spans rooms while excluding self, expired, and dead sessions", async () => {
	const now = Date.now();
	const roomA = `git-${"4".repeat(32)}`;
	const roomB = `cwd-${"5".repeat(32)}`;
	const self = presence({ roomId: roomA, startedAt: now });
	const sameRoom = presence({ roomId: roomA, startedAt: now + 1, sessionName: "Same room" });
	const otherRoom = presence({ roomId: roomB, startedAt: now + 2, sessionName: "Other room" });
	const expired = presence({ roomId: roomB, startedAt: now + 3, leaseExpiresAt: now - 1 });
	const dead = presence({ roomId: roomB, startedAt: now + 4, pid: 99_999_999 });
	await Promise.all([self, sameRoom, otherRoom, expired, dead].map(coordinator.writePresence));

	const peers = coordinator
		.listAllActivePeers(self.runtimeId, now)
		.filter((peer: PeerPresence) => peer.roomId === roomA || peer.roomId === roomB);
	assert.deepEqual(peers.map((peer: PeerPresence) => peer.runtimeId), [sameRoom.runtimeId, otherRoom.runtimeId]);
});

test("cross-room messages are routed only through the target room", async () => {
	const senderRoom = `git-${"6".repeat(32)}`;
	const targetRoom = `cwd-${"7".repeat(32)}`;
	const target = presence({ roomId: targetRoom });
	await coordinator.writePresence(target);
	const envelope = coordinator.createEnvelope({
		roomId: target.roomId,
		targetRuntimeId: target.runtimeId,
		sender: {
			runtimeId: crypto.randomUUID(),
			sessionId: crypto.randomUUID(),
			worktreeRoot: process.cwd(),
		},
		message: "cross-room coordination",
	});

	await coordinator.enqueueMessage(envelope);
	assert.equal(coordinator.readInbox(senderRoom, target.runtimeId).length, 0);
	assert.deepEqual(
		coordinator.readInbox(targetRoom, target.runtimeId).map((item: { envelope: { id: string } }) => item.envelope.id),
		[envelope.id],
	);
});

test("message envelopes are bounded, delivered, and expired messages are removed", async () => {
	const roomId = `cwd-${"c".repeat(32)}`;
	const targetRuntimeId = crypto.randomUUID();
	const senderRuntimeId = crypto.randomUUID();
	await coordinator.writePresence(presence({ roomId, runtimeId: targetRuntimeId }));
	const base = {
		roomId,
		targetRuntimeId,
		sender: {
			runtimeId: senderRuntimeId,
			sessionId: crypto.randomUUID(),
			worktreeRoot: process.cwd(),
		},
	};
	const envelope = coordinator.createEnvelope({ ...base, message: "coordinate this change" });
	assert.equal(
		coordinator.createEnvelope({ ...base, message: "line one\r\nline two\u0085" }).message,
		"line one\nline two",
	);
	await coordinator.enqueueMessage(envelope);
	assert.deepEqual(coordinator.readInbox(roomId, targetRuntimeId).map((item) => item.envelope.id), [envelope.id]);

	const item = coordinator.readInbox(roomId, targetRuntimeId)[0];
	await coordinator.removeInboxItem(item);
	assert.equal(coordinator.readInbox(roomId, targetRuntimeId).length, 0);

	const expired = coordinator.createEnvelope({ ...base, message: "old", now: 0 });
	await coordinator.enqueueMessage(expired);
	assert.equal(coordinator.readInbox(roomId, targetRuntimeId).length, 0);
	assert.throws(
		() => coordinator.createEnvelope({ ...base, message: "x".repeat(coordinator.MAX_MESSAGE_BYTES + 1) }),
		/at most/,
	);
});

function runWriter(roomId: string, targetRuntimeId: string, prefix: string, count: number): Promise<void> {
	const fixture = path.join(import.meta.dirname, "fixtures", "session_coordinator_writer.mjs");
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [fixture, stateDir, roomId, targetRuntimeId, prefix, String(count)], {
			cwd: path.resolve(import.meta.dirname, ".."),
			stdio: ["ignore", "ignore", "pipe"],
		});
		let stderr = "";
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk) => (stderr += chunk));
		child.on("error", reject);
		child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`${prefix} exited ${code}: ${stderr}`))));
	});
}

test("independent processes preserve concurrent inbox messages", async () => {
	const roomId = `cwd-${"d".repeat(32)}`;
	const targetRuntimeId = crypto.randomUUID();
	await coordinator.writePresence(presence({ roomId, runtimeId: targetRuntimeId }));
	await Promise.all([
		runWriter(roomId, targetRuntimeId, "aaaaaaaa", 15),
		runWriter(roomId, targetRuntimeId, "bbbbbbbb", 15),
		runWriter(roomId, targetRuntimeId, "cccccccc", 15),
		runWriter(roomId, targetRuntimeId, "dddddddd", 15),
	]);
	const messages = coordinator.readInbox(roomId, targetRuntimeId).map((item) => item.envelope.message);
	assert.equal(messages.length, 60);
	for (const prefix of ["aaaaaaaa", "bbbbbbbb", "cccccccc", "dddddddd"]) {
		assert.equal(messages.filter((message) => message.startsWith(prefix)).length, 15);
	}
});

test("concurrent writers cannot exceed the transactional inbox cap", async () => {
	const roomId = `cwd-${"e".repeat(32)}`;
	const targetRuntimeId = crypto.randomUUID();
	const sender = {
		runtimeId: crypto.randomUUID(),
		sessionId: crypto.randomUUID(),
		worktreeRoot: process.cwd(),
	};
	await coordinator.writePresence(presence({ roomId, runtimeId: targetRuntimeId }));
	for (let index = 0; index < coordinator.MAX_INBOX_MESSAGES - 1; index++) {
		await coordinator.enqueueMessage(
			coordinator.createEnvelope({ roomId, targetRuntimeId, sender, message: `seed-${index}` }),
		);
	}
	const attempts = await Promise.allSettled(
		Array.from({ length: 20 }, (_, index) =>
			coordinator.enqueueMessage(
				coordinator.createEnvelope({ roomId, targetRuntimeId, sender, message: `race-${index}` }),
			),
		),
	);
	assert.equal(attempts.filter((attempt) => attempt.status === "fulfilled").length, 1);
	assert.equal(coordinator.readInbox(roomId, targetRuntimeId).length, coordinator.MAX_INBOX_MESSAGES);
});

test("runtime cleanup drains racing messages and rejects delivery after presence removal", async () => {
	const roomId = `cwd-${"1".repeat(32)}`;
	const targetRuntimeId = crypto.randomUUID();
	const sender = {
		runtimeId: crypto.randomUUID(),
		sessionId: crypto.randomUUID(),
		worktreeRoot: process.cwd(),
	};
	await coordinator.writePresence(presence({ roomId, runtimeId: targetRuntimeId }));
	const envelope = coordinator.createEnvelope({ roomId, targetRuntimeId, sender, message: "drain me" });
	await coordinator.enqueueMessage(envelope);
	const racing = Array.from({ length: 20 }, (_, index) =>
		coordinator.createEnvelope({ roomId, targetRuntimeId, sender, message: `race-cleanup-${index}` }),
	);
	const enqueueAttempts = racing.map((message) => coordinator.enqueueMessage(message));
	const drained: string[] = [];
	const cleanup = coordinator.removeRuntimeState(roomId, targetRuntimeId, (message) => drained.push(message.id));
	const results = await Promise.allSettled([...enqueueAttempts, cleanup]);
	assert.equal(results.at(-1)?.status, "fulfilled");
	const deliveredBeforeCleanup = racing
		.filter((_message, index) => results[index]?.status === "fulfilled")
		.map((message) => message.id);
	assert.deepEqual(new Set(drained), new Set([envelope.id, ...deliveredBeforeCleanup]));
	assert.equal(fs.existsSync(coordinator.inboxDir(roomId, targetRuntimeId)), false);
	assert.equal(coordinator.listActivePeers(roomId).some((peer) => peer.runtimeId === targetRuntimeId), false);
	await assert.rejects(
		coordinator.enqueueMessage(
			coordinator.createEnvelope({ roomId, targetRuntimeId, sender, message: "too late" }),
		),
		/no longer live/,
	);
});

test("shutdown with full receipt storage preserves unread messages for a same-process successor", async () => {
	const target = presence({ roomId: `cwd-${"f".repeat(32)}` });
	await coordinator.writePresence(target);
	const makeMessage = (message: string) => coordinator.createEnvelope({
		roomId: target.roomId,
		targetRuntimeId: target.runtimeId,
		targetSessionId: target.sessionId,
		sender: { runtimeId: crypto.randomUUID(), sessionId: crypto.randomUUID(), worktreeRoot: process.cwd() },
		message,
	});
	for (let index = 0; index < coordinator.MAX_SESSION_RECEIPTS - 1; index++) {
		await coordinator.persistSessionReceipt(target.sessionId, makeMessage(`existing-${index}`));
	}
	const first = makeMessage("last available receipt slot");
	const unread = makeMessage("must survive failed shutdown drain");
	// Preserve deterministic drain order even when both envelopes share a millisecond.
	unread.createdAt = first.createdAt + 1;
	await coordinator.enqueueMessage(first);
	await coordinator.enqueueMessage(unread);
	await assert.rejects(
		coordinator.removeRuntimeState(target.roomId, target.runtimeId, async (envelope) => {
			await coordinator.persistSessionReceipt(target.sessionId, envelope);
		}),
		/receipt inbox is full/,
	);
	assert.equal(coordinator.listActivePeers(target.roomId).some((peer) => peer.runtimeId === target.runtimeId), false,
		"an ended runtime must withdraw presence even if its inbox cannot be drained");
	assert.deepEqual(coordinator.readInbox(target.roomId, target.runtimeId).map((item) => item.envelope.id), [unread.id],
		"successful drain items must not be redelivered, and failed items must remain");
	await assert.rejects(coordinator.enqueueMessage(makeMessage("too late")), /no longer live/);
	const successor = presence({ roomId: target.roomId, sessionId: target.sessionId });
	await coordinator.writePresence(successor);
	assert.equal(coordinator.isProcessAlive(target.pid), true, "replacement shares the still-live process");
	await coordinator.removeSessionReceipt(coordinator.readSessionReceipts(target.sessionId)[0]);
	const adopted = await coordinator.adoptSessionInboxMessages(target.roomId, successor.runtimeId, target.sessionId,
		async (envelope) => { await coordinator.persistSessionReceipt(target.sessionId, envelope); });
	assert.equal(adopted, 1);
	assert.ok(coordinator.readSessionReceipts(target.sessionId).some((item) => item.envelope.id === unread.id));
	assert.equal(coordinator.readInbox(target.roomId, target.runtimeId).length, 0);
});

test("coordinator-wide pruning removes stale dead presence across rooms", async () => {
	const roomId = `git-${"8".repeat(32)}`;
	const stale = presence({ roomId, pid: 99_999_999, leaseExpiresAt: 0 });
	await coordinator.writePresence(stale);
	const presencePath = path.join(stateDir, "rooms", roomId, "presence", `${stale.runtimeId}.json`);
	assert.equal(fs.existsSync(presencePath), true);

	await coordinator.pruneCoordinatorState(Date.now() + 25 * 60 * 60 * 1_000);
	assert.equal(fs.existsSync(presencePath), false);
});

test("coordinator-wide pruning preserves live targets during concurrent delivery", async () => {
	const now = Date.now();
	const roomId = `git-${"9".repeat(32)}`;
	const target = presence({ roomId, leaseExpiresAt: now + 20_000 });
	await coordinator.writePresence(target);
	const envelope = coordinator.createEnvelope({
		roomId,
		targetRuntimeId: target.runtimeId,
		sender: {
			runtimeId: crypto.randomUUID(),
			sessionId: crypto.randomUUID(),
			worktreeRoot: process.cwd(),
		},
		message: "deliver while pruning",
	});

	await Promise.all([coordinator.pruneCoordinatorState(now + 25 * 60 * 60 * 1_000), coordinator.enqueueMessage(envelope)]);
	assert.equal(coordinator.listAllActivePeers(undefined, now).some((peer: PeerPresence) => peer.runtimeId === target.runtimeId), true);
	assert.equal(coordinator.readInbox(roomId, target.runtimeId).some((item: { envelope: { id: string } }) => item.envelope.id === envelope.id), true);
});

test("orphan inbox directories are pruned independently of presence files", async () => {
	const roomId = `cwd-${"2".repeat(32)}`;
	const runtimeId = crypto.randomUUID();
	const dir = coordinator.inboxDir(roomId, runtimeId);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const old = new Date(0);
	fs.utimesSync(dir, old, old);
	await coordinator.pruneRoom(roomId, 2 * 24 * 60 * 60 * 1_000);
	assert.equal(fs.existsSync(dir), false);
});

test("legacy presence and envelopes remain valid without protocol-v2 fields", () => {
	const legacyPresence = { ...presence(), protocolVersion: undefined };
	assert.equal(coordinator.normalizePresence(legacyPresence)?.protocolVersion, undefined);
	assert.equal(coordinator.normalizePresence(legacyPresence)?.requestResponseVersion, undefined);
	const legacyEnvelope = coordinator.createEnvelope({
		roomId: legacyPresence.roomId,
		targetRuntimeId: legacyPresence.runtimeId,
		sender: {
			runtimeId: crypto.randomUUID(),
			sessionId: crypto.randomUUID(),
			worktreeRoot: process.cwd(),
		},
		message: "legacy-compatible",
	});
	assert.equal(coordinator.normalizeEnvelope(legacyEnvelope)?.targetSessionId, undefined);
	assert.equal(coordinator.normalizeEnvelope(legacyEnvelope)?.requestAcknowledgment, undefined);
	assert.equal(coordinator.normalizeEnvelope(legacyEnvelope)?.requestResponse, undefined);
});

test("outgoing lifecycle records are private, monotonic, and expose truthful terminal warnings", async () => {
	const now = Date.now();
	const roomId = `cwd-${"0".repeat(32)}`;
	const senderSessionId = "sender-session-status";
	const target = presence({ roomId, sessionId: "target-session-status" });
	await coordinator.writePresence(target);
	const envelope = coordinator.createEnvelope({
		roomId,
		targetRuntimeId: target.runtimeId,
		targetSessionId: target.sessionId,
		sender: {
			runtimeId: crypto.randomUUID(),
			sessionId: senderSessionId,
			worktreeRoot: process.cwd(),
		},
		message: "track me",
		requestAcknowledgment: true,
		now,
	});
	await coordinator.persistOutgoingMessageStatus({ envelope, targetSessionName: "Tracked peer", trackingSupported: true });
	assert.equal(coordinator.readOutgoingMessageStatuses(senderSessionId, envelope.id, now)[0].effectiveStatus, "pending");
	await coordinator.updateOutgoingMessageStatus(senderSessionId, envelope.id, "queued", now + 1);
	const statusPath = path.join(
		stateDir,
		"outgoing-status",
		`session-${crypto.createHash("sha256").update(senderSessionId).digest("hex")}`,
		`${envelope.id}.json`,
	);
	assert.equal(fs.statSync(statusPath).mode & 0o777, 0o600);

	await coordinator.updateOutgoingMessageStatus(senderSessionId, envelope.id, "delivered", now + 1);
	await coordinator.updateOutgoingMessageStatus(senderSessionId, envelope.id, "surfaced", now + 2);
	await coordinator.updateOutgoingMessageStatus(senderSessionId, envelope.id, "acknowledged", now + 3);
	await coordinator.updateOutgoingMessageStatus(senderSessionId, envelope.id, "delivered", now + 4);
	let status = coordinator.readOutgoingMessageStatuses(senderSessionId, envelope.id, now + 4)[0];
	assert.equal(status.effectiveStatus, "acknowledged", "later lower-ranked writes must not regress status");
	await coordinator.updateOutgoingMessageStatus(senderSessionId, envelope.id, "replied", now + 5);
	status = coordinator.readOutgoingMessageStatuses(senderSessionId, envelope.id, now + 5)[0];
	assert.equal(status.effectiveStatus, "replied");
	assert.equal(status.acknowledgmentRequested, true);
	assert.equal(status.responseRequested, undefined);
	assert.equal(status.responseStatus, undefined);

	const unread = coordinator.createEnvelope({
		roomId,
		targetRuntimeId: target.runtimeId,
		targetSessionId: target.sessionId,
		sender: { runtimeId: crypto.randomUUID(), sessionId: senderSessionId, worktreeRoot: process.cwd() },
		message: "runtime exits first",
		now,
	});
	await coordinator.persistOutgoingMessageStatus({ envelope: unread, trackingSupported: true });
	await coordinator.updateOutgoingMessageStatus(senderSessionId, unread.id, "queued", now + 1);
	await coordinator.writePresence({ ...target, sessionId: "target-switched-sessions" });
	assert.equal(
		coordinator.readOutgoingMessageStatuses(senderSessionId, unread.id, now + 5)[0].effectiveStatus,
		"unread_session_ended",
		"a reused runtime must not count as the originally targeted Pi session",
	);
	await coordinator.removeRuntimeState(roomId, target.runtimeId);
	assert.equal(
		coordinator.readOutgoingMessageStatuses(senderSessionId, unread.id, now + 10)[0].effectiveStatus,
		"unread_session_ended",
	);

	const expired = coordinator.createEnvelope({
		roomId,
		targetRuntimeId: crypto.randomUUID(),
		targetSessionId: "expired-target",
		sender: { runtimeId: crypto.randomUUID(), sessionId: senderSessionId, worktreeRoot: process.cwd() },
		message: "expire me",
		now: 0,
	});
	await coordinator.persistOutgoingMessageStatus({ envelope: expired, trackingSupported: true });
	assert.equal(
		coordinator.readOutgoingMessageStatuses(senderSessionId, expired.id, expired.expiresAt + 1)[0].effectiveStatus,
		"expired",
	);

	const legacyUntracked = coordinator.createEnvelope({
		roomId,
		targetRuntimeId: crypto.randomUUID(),
		sender: { runtimeId: crypto.randomUUID(), sessionId: senderSessionId, worktreeRoot: process.cwd() },
		message: "legacy status remains unknown",
		now: 0,
	});
	await coordinator.persistOutgoingMessageStatus({ envelope: legacyUntracked, trackingSupported: false });
	await coordinator.updateOutgoingMessageStatus(senderSessionId, legacyUntracked.id, "queued", 1);
	assert.equal(
		coordinator.readOutgoingMessageStatuses(senderSessionId, legacyUntracked.id, legacyUntracked.expiresAt + 1)[0]
			.effectiveStatus,
		"queued",
		"legacy peers must not produce false unread or expired claims",
	);
});

test("missed heartbeats do not report termination of live exact-session targets or successors", async () => {
	const now = Date.now();
	const target = presence({ roomId: `cwd-${"9".repeat(32)}`, leaseExpiresAt: now + 1_000 });
	const senderSessionId = "heartbeat-status-sender";
	await coordinator.writePresence(target);
	const envelope = coordinator.createEnvelope({
		roomId: target.roomId,
		targetRuntimeId: target.runtimeId,
		targetSessionId: target.sessionId,
		sender: { runtimeId: crypto.randomUUID(), sessionId: senderSessionId, worktreeRoot: process.cwd() },
		message: "A slow event loop is not an ended session.", now,
	});
	await coordinator.persistOutgoingMessageStatus({ envelope, trackingSupported: true });
	await coordinator.enqueueMessage(envelope);
	await coordinator.updateOutgoingMessageStatus(senderSessionId, envelope.id, "queued", now);
	const afterLease = now + 2_000;
	assert.equal(coordinator.listActivePeers(target.roomId, undefined, afterLease).length, 0, "discovery still requires a fresh heartbeat");
	assert.equal(coordinator.isProcessAlive(target.pid), true);
	assert.equal(coordinator.readOutgoingMessageStatuses(senderSessionId, envelope.id, afterLease)[0].effectiveStatus, "queued");
	assert.equal(coordinator.readInbox(target.roomId, target.runtimeId).length, 1);
	const successor = { ...target, runtimeId: crypto.randomUUID() };
	await coordinator.writePresence(successor);
	await coordinator.removeRuntimeState(target.roomId, target.runtimeId);
	assert.equal(coordinator.readOutgoingMessageStatuses(senderSessionId, envelope.id, afterLease)[0].effectiveStatus, "queued", "a live successor with an expired lease still owns the exact session");
	await coordinator.writePresence({ ...successor, sessionId: "different-session" });
	assert.equal(coordinator.readOutgoingMessageStatuses(senderSessionId, envelope.id, afterLease)[0].effectiveStatus, "unread_session_ended");
	// A definitely exited process must not count as a live successor.
	const exitedPid = Number(execFileSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" }));
	assert.equal(coordinator.isProcessAlive(exitedPid), false);
	await coordinator.writePresence({ ...successor, pid: exitedPid });
	assert.equal(coordinator.readOutgoingMessageStatuses(senderSessionId, envelope.id, afterLease)[0].effectiveStatus, "unread_session_ended");
	await coordinator.writePresence(successor);
	assert.equal(coordinator.readOutgoingMessageStatuses(senderSessionId, envelope.id, envelope.expiresAt + 1)[0].effectiveStatus, "expired", "liveness must not defeat message TTL");
	await coordinator.removeRuntimeState(target.roomId, successor.runtimeId);
});

test("outgoing lifecycle storage is capped and pruned after retention", async () => {
	const senderSessionId = "bounded-status-sender";
	const sender = { runtimeId: crypto.randomUUID(), sessionId: senderSessionId, worktreeRoot: process.cwd() };
	const ids: string[] = [];
	for (let index = 0; index < coordinator.MAX_OUTGOING_STATUS_RECORDS + 5; index++) {
		const envelope = coordinator.createEnvelope({
			roomId: `cwd-${"f".repeat(32)}`,
			targetRuntimeId: crypto.randomUUID(),
			targetSessionId: "bounded-target",
			sender,
			message: `bounded-${index}`,
			now: index,
		});
		ids.push(envelope.id);
		await coordinator.persistOutgoingMessageStatus({ envelope, trackingSupported: true });
	}
	const statuses = coordinator.readOutgoingMessageStatuses(senderSessionId, undefined, 1_000);
	assert.equal(statuses.length, coordinator.MAX_OUTGOING_STATUS_RECORDS);
	assert.equal(statuses.some((status: { messageId: string }) => status.messageId === ids[0]), false);
	assert.equal(statuses.some((status: { messageId: string }) => status.messageId === ids.at(-1)), true);
	const racingEnvelope = coordinator.createEnvelope({
		roomId: `cwd-${"f".repeat(32)}`,
		targetRuntimeId: crypto.randomUUID(),
		targetSessionId: "bounded-target",
		sender,
		message: "racing-cap-write",
		now: coordinator.MAX_OUTGOING_STATUS_RECORDS + 10,
	});
	await Promise.all([
		coordinator.persistOutgoingMessageStatus({ envelope: racingEnvelope, trackingSupported: true }),
		coordinator.updateOutgoingMessageStatus(senderSessionId, ids.at(-1)!, "queued"),
	]);
	assert.equal(
		coordinator.readOutgoingMessageStatuses(senderSessionId, undefined, 1_000).length,
		coordinator.MAX_OUTGOING_STATUS_RECORDS,
	);
	await coordinator.pruneOutgoingMessageStatuses(
		coordinator.DEFAULT_MESSAGE_TTL_MS + 25 * 60 * 60 * 1_000,
	);
	assert.equal(coordinator.readOutgoingMessageStatuses(senderSessionId).length, 0);
});

test("a same-room successor adopts only messages bound to its exact Pi session id", async () => {
	const roomId = `cwd-${"a".repeat(32)}`;
	const predecessor = presence({ roomId, sessionId: "stable-target-session" });
	await coordinator.writePresence(predecessor);
	const sender = { runtimeId: crypto.randomUUID(), sessionId: "sender", worktreeRoot: process.cwd() };
	const matching = coordinator.createEnvelope({
		roomId,
		targetRuntimeId: predecessor.runtimeId,
		targetSessionId: predecessor.sessionId,
		sender,
		message: "adopt me",
	});
	const mismatched = coordinator.createEnvelope({
		roomId,
		targetRuntimeId: predecessor.runtimeId,
		targetSessionId: "different-session",
		sender,
		message: "do not adopt me",
	});
	const legacy = coordinator.createEnvelope({
		roomId,
		targetRuntimeId: predecessor.runtimeId,
		sender,
		message: "legacy message fails closed",
	});
	await coordinator.enqueueMessage(matching);
	await coordinator.enqueueMessage(legacy);
	await assert.rejects(coordinator.enqueueMessage(mismatched), /changed Pi sessions/);
	await coordinator.writePresence({ ...predecessor, sessionId: "different-session" });
	await coordinator.enqueueMessage(mismatched);
	await coordinator.writePresence({ ...predecessor, sessionId: "different-session", pid: 99_999_999 });

	const adopted: string[] = [];
	const count = await coordinator.adoptSessionInboxMessages(
		roomId,
		crypto.randomUUID(),
		predecessor.sessionId,
		(envelope: { id: string }) => adopted.push(envelope.id),
	);
	assert.equal(count, 1);
	assert.deepEqual(adopted, [matching.id]);
	assert.deepEqual(
		new Set(
			coordinator.readInbox(roomId, predecessor.runtimeId).map((item: { envelope: { id: string } }) => item.envelope.id),
		),
		new Set([mismatched.id, legacy.id]),
	);
});

test("recipient session receipts enforce transactional backpressure", async () => {
	const now = Date.now();
	const sessionId = "bounded-recipient-session";
	const sender = { runtimeId: crypto.randomUUID(), sessionId: "receipt-sender", worktreeRoot: process.cwd() };
	const receipts: Array<{ path: string; envelope: { id: string } }> = [];
	for (let index = 0; index < coordinator.MAX_SESSION_RECEIPTS; index++) {
		const envelope = coordinator.createEnvelope({
			roomId: `cwd-${"7".repeat(32)}`,
			targetRuntimeId: crypto.randomUUID(),
			targetSessionId: sessionId,
			sender,
			message: `receipt-${index}`,
			now: now + index,
		});
		receipts.push(await coordinator.persistSessionReceipt(sessionId, envelope));
	}
	const overflow = coordinator.createEnvelope({
		roomId: `cwd-${"7".repeat(32)}`,
		targetRuntimeId: crypto.randomUUID(),
		targetSessionId: sessionId,
		sender,
		message: "overflow",
	});
	await assert.rejects(coordinator.persistSessionReceipt(sessionId, overflow), /receipt inbox is full/);
	await coordinator.removeSessionReceipt(receipts[0]);
	await coordinator.persistSessionReceipt(sessionId, overflow);
	assert.equal(coordinator.readSessionReceipts(sessionId).length, coordinator.MAX_SESSION_RECEIPTS);
});

test("session receipts remain durable independently of Pi session-file creation", async () => {
	const sessionId = "custom.session-1";
	const envelope = coordinator.createEnvelope({
		roomId: `cwd-${"3".repeat(32)}`,
		targetRuntimeId: crypto.randomUUID(),
		sender: {
			runtimeId: crypto.randomUUID(),
			sessionId: crypto.randomUUID(),
			worktreeRoot: process.cwd(),
		},
		message: "durable receipt",
	});
	const receipt = await coordinator.persistSessionReceipt(sessionId, envelope);
	assert.match(path.basename(path.dirname(receipt.path)), /^session-[0-9a-f]{64}$/);
	assert.doesNotMatch(receipt.path, /custom\.session-1/);
	assert.equal(fs.existsSync(receipt.path), true);
	assert.equal(fs.statSync(receipt.path).mode & 0o777, 0o600);
	assert.deepEqual(coordinator.readSessionReceipts(sessionId).map((item) => item.envelope.id), [envelope.id]);
	await coordinator.removeSessionReceipt(receipt);
	assert.equal(coordinator.readSessionReceipts(sessionId).length, 0);
});

function responseFixture() {
	const target = presence({ requestResponseVersion: 1 });
	const envelope = coordinator.createEnvelope({
		roomId: target.roomId, targetRuntimeId: target.runtimeId, targetSessionId: target.sessionId,
		sender: { runtimeId: crypto.randomUUID(), sessionId: crypto.randomUUID(), worktreeRoot: process.cwd() },
		message: "private request body must not enter the ledger", requestResponse: true,
	});
	const binding: ResponseRequestBinding = { messageId: envelope.id, senderSessionId: envelope.sender.sessionId,
		recipientSessionId: target.sessionId, expiresAt: envelope.expiresAt };
	const ledgerPath = path.join(stateDir, "response-requests",
		`session-${crypto.createHash("sha256").update(target.sessionId).digest("hex")}.json`);
	const status = (now = Date.now()) => coordinator.readOutgoingMessageStatuses(binding.senderSessionId, binding.messageId, now)[0];
	return { target, envelope, binding, ledgerPath, status };
}

async function childClaim(binding: ResponseRequestBinding, operation: "claimRequestReply" | "claimPeerWake" = "claimRequestReply") {
	const sourceUrl = new URL("../extensions/_shared/coordinator-state.ts", import.meta.url).href;
	const source = `
		const state = await import(${JSON.stringify(sourceUrl)});
		const binding = ${JSON.stringify(binding)};
		const result = await state[${JSON.stringify(operation)}](binding);
		process.stdout.write(JSON.stringify({result, pid:process.pid}));
	`;
	return new Promise<{ result: string | boolean; pid: number }>((resolve, reject) => {
		const child = spawn(process.execPath, ["--no-warnings", "--input-type=module", "-e", source], {
			env: { ...process.env, PI_SESSION_COORDINATOR_DIR: stateDir }, stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (data) => { stdout += data; });
		child.stderr.on("data", (data) => { stderr += data; });
		child.on("error", reject);
		child.on("close", (code) => {
			if (code !== 0) return reject(new Error(`${operation} child exited ${code}: ${stderr}`));
			try { resolve(JSON.parse(stdout)); } catch (error) { reject(error); }
		});
	});
}

test("response requests preserve protocol-v2 fields and reject invalid combinations", () => {
	const { target, envelope } = responseFixture();
	const normalized = coordinator.normalizePresence(target)!;
	assert.equal(normalized.protocolVersion, 2);
	assert.equal(normalized.requestResponseVersion, 1);
	assert.deepEqual(normalized.capabilities, ["messages"]);
	assert.equal(coordinator.normalizePresence({ ...target, requestResponseVersion: 2 }), undefined);
	assert.equal(coordinator.normalizeEnvelope(envelope)?.requestResponse, true);
	assert.equal(coordinator.createEnvelope({ ...envelope, requestResponse: false, targetSessionId: undefined }).requestResponse, undefined);
	for (const overrides of [{ targetSessionId: undefined }, { targetSessionId: "" }, { hops: 1 },
		{ inReplyTo: crypto.randomUUID() }, { requestResponse: "yes" }]) {
		assert.equal(coordinator.normalizeEnvelope({ ...envelope, ...overrides }), undefined);
		assert.throws(() => coordinator.createEnvelope({ ...envelope, ...overrides } as any));
	}
});

test("priority notices require an exact, capable recipient and cannot request or deliver replies", async () => {
	const { target, envelope } = responseFixture();
	const input = { ...envelope, requestResponse: false, priority: true };
	const notice = coordinator.createEnvelope(input);
	assert.equal(coordinator.normalizeEnvelope(notice)?.priority, true);
	assert.equal(coordinator.createEnvelope({ ...input, priority: false }).priority, undefined);
	for (const overrides of [{ targetSessionId: undefined }, { requestResponse: true }, { requestAcknowledgment: true },
		{ hops: 1 }, { inReplyTo: crypto.randomUUID() }, { priority: "true" }]) {
		assert.equal(coordinator.normalizeEnvelope({ ...notice, ...overrides }), undefined);
		assert.throws(() => coordinator.createEnvelope({ ...input, ...overrides } as any));
	}
	assert.equal(coordinator.normalizePresence({ ...target, priorityVersion: 2 }), undefined);
	assert.equal(coordinator.normalizePresence({ ...target, requestResponseVersion: undefined, ephemeral: true, priorityVersion: 1 }), undefined);
	await coordinator.writePresence(target);
	await assert.rejects(coordinator.enqueueMessage(notice), /does not support priority/);
	await coordinator.writePresence({ ...target, priorityVersion: 1 });
	await coordinator.enqueueMessage(notice);
	assert.equal(coordinator.readInbox(target.roomId, target.runtimeId)[0]?.envelope.priority, true);
});

test("ephemeral presence preserves its label and rejects contradictory reply support", async () => {
	const { target, envelope } = responseFixture();
	const ephemeral = { ...target, ephemeral: true as const, requestResponseVersion: undefined };
	assert.equal(coordinator.normalizePresence(ephemeral)?.ephemeral, true);
	assert.equal(coordinator.normalizePresence({ ...target, ephemeral: true }), undefined);
	assert.equal(coordinator.normalizePresence({ ...ephemeral, ephemeral: "true" }), undefined);
	assert.equal(coordinator.normalizePresence({ ...ephemeral, requestResponseVersion: 0 }), undefined);
	await coordinator.writePresence(ephemeral);
	await assert.rejects(coordinator.enqueueMessage(envelope), /does not support response requests/);
});

test("recipient response status reads are exact-bound, read-only and reflect consumed attempts", async () => {
	const { binding, ledgerPath } = responseFixture();
	assert.equal(coordinator.readResponseRequestStatus(binding), "pending");
	assert.equal(fs.existsSync(ledgerPath), false, "reading must not claim or create ledger state");
	assert.equal(coordinator.readResponseRequestStatus(binding, binding.expiresAt), "expired");
	assert.throws(() => coordinator.readResponseRequestStatus({ ...binding, messageId: "invalid" }), /Invalid/);
	await coordinator.claimRequestReply(binding);
	assert.equal(coordinator.readResponseRequestStatus(binding), "unanswered");
	assert.throws(() => coordinator.readResponseRequestStatus({ ...binding, senderSessionId: "other" }), /binding mismatch/);
	await coordinator.markRequestReplyQueued(binding);
	assert.equal(coordinator.readResponseRequestStatus(binding), "answered");
	fs.writeFileSync(ledgerPath, "{");
	assert.throws(() => coordinator.readResponseRequestStatus(binding), /corrupt/);
});

test("response enqueue rechecks support and exact target under the inbox lock", async () => {
	const { target, envelope } = responseFixture();
	await coordinator.writePresence({ ...target, requestResponseVersion: undefined });
	await assert.rejects(coordinator.enqueueMessage(envelope), /does not support response requests/);
	await coordinator.enqueueMessage({ ...envelope, id: crypto.randomUUID(), requestResponse: undefined });
	await coordinator.writePresence(target);
	await coordinator.enqueueMessage(envelope);
	assert.equal(coordinator.readInbox(target.roomId, target.runtimeId).length, 2);
	await coordinator.writePresence({ ...target, sessionId: crypto.randomUUID() });
	await assert.rejects(coordinator.enqueueMessage({ ...envelope, id: crypto.randomUUID() }), /changed Pi sessions/);
	await coordinator.writePresence(target);

	const lockPath = path.join(path.dirname(coordinator.inboxDir(target.roomId, target.runtimeId)), `${target.runtimeId}.lock`);
	let enqueue: Promise<unknown>;
	await withInterprocessLock(lockPath, async () => {
		enqueue = coordinator.enqueueMessage({ ...envelope, id: crypto.randomUUID() }).then(() => "unexpected success", (error) => error);
		await coordinator.writePresence({ ...target, requestResponseVersion: undefined });
	});
	assert.match(String(await enqueue!), /does not support response requests/);
	assert.equal(coordinator.readInbox(target.roomId, target.runtimeId).length, 2);
});

test("revocation just before the atomic reply claim leaves the request pending", async () => {
	const { binding, ledgerPath } = responseFixture();
	await assert.rejects(coordinator.claimRequestReply(binding, () => { throw new Error("revoked"); }), /revoked/);
	assert.equal(fs.existsSync(ledgerPath), false);
	assert.equal(coordinator.readResponseRequestStatus(binding), "pending");
	assert.equal(await coordinator.claimRequestReply(binding), true);
});

test("reply claims are private, body-free, exact-bound, and consumed across reload", async () => {
	const { binding, ledgerPath, envelope } = responseFixture();
	assert.equal(await coordinator.claimRequestReply(binding), true);
	assert.equal(fs.statSync(ledgerPath).mode & 0o777, 0o600);
	assert.equal(fs.statSync(path.dirname(ledgerPath)).mode & 0o777, 0o700);
	assert.equal(fs.readFileSync(ledgerPath, "utf8").includes(envelope.message), false);
	const reloaded = await import(`../extensions/_shared/coordinator-state.ts?reload=${crypto.randomUUID()}`);
	assert.equal(await reloaded.claimRequestReply(binding), false);
	for (const changed of [{ senderSessionId: "wrong" }, { expiresAt: binding.expiresAt + 1 }]) {
		await assert.rejects(coordinator.claimRequestReply({ ...binding, ...changed }), /binding mismatch/);
		await assert.rejects(coordinator.markRequestReplyQueued({ ...binding, ...changed }), /binding mismatch/);
	}
	assert.equal(await coordinator.claimRequestReply({ ...binding, recipientSessionId: crypto.randomUUID() }), true);
});

test("independent processes cannot duplicate requested reply claims", async () => {
	const { binding, envelope, status } = responseFixture();
	await coordinator.persistOutgoingMessageStatus({ envelope, trackingSupported: true });
	const replies = await Promise.all(Array.from({ length: 6 }, () => childClaim(binding)));
	assert.equal(replies.filter((item) => item.result === true).length, 1);
	assert.equal(replies.filter((item) => item.result === false).length, 5);
	assert.equal(status().responseStatus, "unanswered", "unconfirmed publication is not answered");
});

test("response status uses ledger evidence rather than delivery rank and survives uncertain reply failure", async () => {
	const { binding, envelope, status } = responseFixture();
	const record = await coordinator.persistOutgoingMessageStatus({ envelope, trackingSupported: true });
	assert.equal(record.responseRequested, true);
	assert.equal(status().responseStatus, "pending");
	assert.equal(coordinator.normalizeMessageStatusRecord({ ...record, responseRequested: "true" }), undefined);
	assert.equal(coordinator.normalizeMessageStatusRecord({ ...record, targetSessionId: undefined }), undefined);
	await coordinator.updateOutgoingMessageStatus(binding.senderSessionId, binding.messageId, "surfaced");
	assert.equal(status(binding.expiresAt).effectiveStatus, "surfaced");
	assert.equal(status(binding.expiresAt).responseStatus, "expired", "surfacing does not defeat request expiry");
	await coordinator.updateOutgoingMessageStatus(binding.senderSessionId, binding.messageId, "replied");
	assert.equal(status().responseStatus, "pending", "delivery rank alone cannot prove a response");
	await assert.rejects(coordinator.markRequestReplyQueued(binding), /not claimed/);
	assert.equal(await coordinator.claimRequestReply(binding), true);
	assert.equal(status().responseStatus, "unanswered");
	const reloaded = await import(`../extensions/_shared/coordinator-state.ts?replyReload=${crypto.randomUUID()}`);
	assert.equal(await reloaded.claimRequestReply(binding), false, "uncertain enqueue failures are not retried");
	await coordinator.markRequestReplyQueued(binding);
	await coordinator.markRequestReplyQueued(binding);
	assert.equal(status().responseStatus, "answered");
	assert.equal(status(binding.expiresAt + 1).responseStatus, "answered", "confirmed replies retain their terminal outcome");
});

test("response ledger cap retains unexpired tombstones and reclaims only expired inactive records", async (t) => {
	const now = Date.now();
	t.mock.timers.enable({ apis: ["Date"], now });
	const { binding, ledgerPath, envelope, status } = responseFixture();
	await coordinator.persistOutgoingMessageStatus({ envelope, trackingSupported: true });
	const bindings = [binding, ...Array.from({ length: coordinator.MAX_RESPONSE_REQUESTS - 1 }, () => ({ ...binding, messageId: crypto.randomUUID() }))];
	for (const item of bindings) assert.equal(await coordinator.claimRequestReply(item), true);
	await coordinator.markRequestReplyQueued(bindings[0]);
	const extra = { ...binding, messageId: crypto.randomUUID(), expiresAt: binding.expiresAt + 1000 };
	await assert.rejects(coordinator.claimRequestReply(extra), /ledger is full/);
	assert.equal(await coordinator.claimRequestReply(bindings[0]), false, "answered tombstones are not evicted");
	assert.equal(JSON.parse(fs.readFileSync(ledgerPath, "utf8")).requests.length, coordinator.MAX_RESPONSE_REQUESTS);
	t.mock.timers.setTime(binding.expiresAt + 1);
	assert.equal(await coordinator.claimRequestReply(extra), true);
	assert.equal(JSON.parse(fs.readFileSync(ledgerPath, "utf8")).requests.length, 1);
	assert.equal(status().responseStatus, "answered", "pruning an expired replay guard must not erase the sender's confirmed answer");
	assert.equal(await coordinator.claimRequestReply(bindings[0]), false, "expired claims cannot be re-created after pruning");
});

test("malformed existing ledgers fail closed for every operation and status read", async () => {
	const { binding, ledgerPath, envelope, status } = responseFixture();
	await coordinator.persistOutgoingMessageStatus({ envelope, trackingSupported: true });
	await coordinator.claimRequestReply(binding);
	const valid = JSON.parse(fs.readFileSync(ledgerPath, "utf8"));
	const corruptions = ["{", "null", "{}", JSON.stringify({ ...valid, version: 2 }),
		JSON.stringify({ ...valid, recipientSessionId: "wrong-recipient" }),
		JSON.stringify({ ...valid, requests: [valid.requests[0], valid.requests[0]] }),
		JSON.stringify({ ...valid, requests: [{ ...valid.requests[0], replyAttempted: false }] }),
		JSON.stringify({ ...valid, requests: [{ ...valid.requests[0], replyAttempted: undefined, replyQueued: true }] }),
		JSON.stringify({ ...valid, requests: [{ ...binding }] }),
		JSON.stringify({ ...valid, requests: Array(coordinator.MAX_RESPONSE_REQUESTS + 1).fill(valid.requests[0]) })];
	for (const corrupt of corruptions) {
		fs.writeFileSync(ledgerPath, corrupt);
		await assert.rejects(coordinator.claimRequestReply(binding), /corrupt/i);
		await assert.rejects(coordinator.markRequestReplyQueued(binding), /corrupt/i);
		assert.throws(() => status(), /corrupt/i);
		assert.equal(fs.readFileSync(ledgerPath, "utf8"), corrupt, "corruption is never reset to an empty ledger");
	}
	fs.writeFileSync(ledgerPath, JSON.stringify(valid));
	assert.equal(await coordinator.claimRequestReply(binding), false);
});

function wakeFixture() {
	const fixture = responseFixture();
	const ledgerPath = path.join(stateDir, "peer-wake-claims", path.basename(fixture.ledgerPath));
	return { ...fixture, ledgerPath };
}

test("auto-wake presence capability is retained only with durable response support", async () => {
	const target = presence({ requestResponseVersion: 1, autoWakeVersion: 1 });
	assert.equal(coordinator.normalizePresence(target)?.autoWakeVersion, 1);
	assert.equal(coordinator.normalizePresence(presence())?.autoWakeVersion, undefined);
	for (const overrides of [{ autoWakeVersion: 2 }, { autoWakeVersion: "1" }, { autoWakeVersion: null },
		{ requestResponseVersion: undefined }, { requestResponseVersion: 2 }, { ephemeral: true },
		{ ephemeral: true, requestResponseVersion: undefined }]) {
		assert.equal(coordinator.normalizePresence({ ...target, ...overrides }), undefined);
	}
	await coordinator.writePresence(target);
	assert.equal(coordinator.listActivePeers(target.roomId).find((peer) => peer.runtimeId === target.runtimeId)?.autoWakeVersion, 1);
});

test("wake attempts are private, body-free, durable, read-only on lookup, and independent of replies", async () => {
	const { binding, ledgerPath, envelope, status } = wakeFixture();
	assert.equal(coordinator.hasPeerWakeClaim(binding), false);
	assert.equal(fs.existsSync(ledgerPath), false, "lookup must not create a claim");
	await coordinator.persistOutgoingMessageStatus({ envelope, trackingSupported: true });
	assert.equal(await coordinator.claimPeerWake({ ...binding, message: envelope.message } as ResponseRequestBinding), true);
	assert.equal(coordinator.hasPeerWakeClaim(binding), true);
	assert.equal(fs.statSync(ledgerPath).mode & 0o777, 0o600);
	assert.equal(fs.statSync(path.dirname(ledgerPath)).mode & 0o777, 0o700);
	assert.equal(fs.readFileSync(ledgerPath, "utf8").includes(envelope.message), false);
	assert.equal(status().responseStatus, "pending", "wake scheduling is not a reply attempt or an answer");
	const reloaded = await import(`../extensions/_shared/coordinator-state.ts?wakeReload=${crypto.randomUUID()}`);
	assert.equal(reloaded.hasPeerWakeClaim(binding), true);
	assert.equal(await reloaded.claimPeerWake(binding), false, "uncertain scheduling must never be retried");
	assert.equal(await coordinator.claimRequestReply(binding), true, "wake does not consume the reply ledger");
	await coordinator.markRequestReplyQueued(binding);
	assert.equal(await coordinator.claimPeerWake(binding), false);
	assert.equal(status().responseStatus, "answered");

	const reply = coordinator.createEnvelope({ roomId: envelope.roomId, targetRuntimeId: envelope.sender.runtimeId,
		targetSessionId: binding.senderSessionId,
		sender: { runtimeId: envelope.targetRuntimeId, sessionId: binding.recipientSessionId, worktreeRoot: process.cwd() },
		message: "reply body", inReplyTo: binding.messageId, hops: 1 });
	const replyBinding = { messageId: reply.id, senderSessionId: reply.sender.sessionId,
		recipientSessionId: reply.targetSessionId!, expiresAt: reply.expiresAt };
	assert.equal(await coordinator.claimPeerWake(replyBinding), true, "reply message IDs are independently wakeable");
	assert.equal(coordinator.hasPeerWakeClaim(replyBinding), true);
	assert.equal(await coordinator.claimPeerWake(replyBinding), false);
});

test("independent processes cannot duplicate exact-session wake attempts", async () => {
	const { binding } = wakeFixture();
	const claims = await Promise.all(Array.from({ length: 6 }, () => childClaim(binding, "claimPeerWake")));
	assert.equal(claims.filter((item) => item.result === true).length, 1);
	assert.equal(claims.filter((item) => item.result === false).length, 5);
	assert.equal(coordinator.hasPeerWakeClaim(binding), true);
	assert.equal(coordinator.readResponseRequestStatus(binding), "pending");
});

test("wake bindings validate identities and reject sender or expiry mismatches", async () => {
	const { binding, ledgerPath } = wakeFixture();
	for (const overrides of [{ messageId: "invalid" }, { senderSessionId: "" }, { recipientSessionId: "" },
		{ senderSessionId: 1 }, { recipientSessionId: null }, { senderSessionId: "x".repeat(1025) },
		{ recipientSessionId: "x".repeat(1025) }, { expiresAt: 0 }, { expiresAt: NaN }, { expiresAt: Infinity }]) {
		const invalid = { ...binding, ...overrides } as ResponseRequestBinding;
		await assert.rejects(coordinator.claimPeerWake(invalid), /Invalid peer wake binding/);
		assert.throws(() => coordinator.hasPeerWakeClaim(invalid), /Invalid peer wake binding/);
	}
	assert.equal(fs.existsSync(ledgerPath), false);
	assert.equal(await coordinator.claimPeerWake(binding), true);
	const original = fs.readFileSync(ledgerPath, "utf8");
	for (const overrides of [{ senderSessionId: "wrong" }, { expiresAt: binding.expiresAt + 1 }, { expiresAt: 1 }]) {
		const mismatch = { ...binding, ...overrides };
		await assert.rejects(coordinator.claimPeerWake(mismatch), /binding mismatch/);
		assert.throws(() => coordinator.hasPeerWakeClaim(mismatch), /binding mismatch/);
	}
	assert.equal(fs.readFileSync(ledgerPath, "utf8"), original);
	const otherSession = { ...binding, recipientSessionId: crypto.randomUUID() };
	assert.equal(coordinator.hasPeerWakeClaim(otherSession), false);
	assert.equal(await coordinator.claimPeerWake(otherSession), true, "different exact sessions have separate guards");
});

test("wake ledger capacity retains every unexpired claim and prunes only expired attempts", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
	const { binding, ledgerPath } = wakeFixture();
	assert.equal(await coordinator.claimPeerWake({ ...binding, expiresAt: Date.now() }), false);
	assert.equal(fs.existsSync(ledgerPath), false);
	assert.equal(coordinator.MAX_PEER_WAKE_CLAIMS, 100);
	const bindings = [binding, ...Array.from({ length: coordinator.MAX_PEER_WAKE_CLAIMS - 1 }, () => ({ ...binding, messageId: crypto.randomUUID() }))];
	for (const item of bindings) assert.equal(await coordinator.claimPeerWake(item), true);
	const extra = { ...binding, messageId: crypto.randomUUID(), expiresAt: binding.expiresAt + 1000 };
	const full = fs.readFileSync(ledgerPath, "utf8");
	await assert.rejects(coordinator.claimPeerWake(extra), /ledger is full/);
	assert.equal(fs.readFileSync(ledgerPath, "utf8"), full);
	for (const item of bindings) assert.equal(coordinator.hasPeerWakeClaim(item), true);
	assert.equal(await coordinator.claimPeerWake(binding), false, "duplicate remains false even at capacity");
	t.mock.timers.setTime(binding.expiresAt);
	assert.equal(coordinator.hasPeerWakeClaim(binding), false);
	assert.equal(await coordinator.claimPeerWake(binding), false);
	assert.equal(await coordinator.claimPeerWake(extra), true);
	assert.equal(JSON.parse(fs.readFileSync(ledgerPath, "utf8")).claims.length, 1);
	assert.equal(await coordinator.claimPeerWake(binding), false, "pruning must not revive expired attempts");
});

test("corrupt or unreadable wake ledgers fail closed without resetting consumed attempts", async () => {
	const { binding, ledgerPath } = wakeFixture();
	await coordinator.claimPeerWake(binding);
	const valid = JSON.parse(fs.readFileSync(ledgerPath, "utf8"));
	const corruptions = ["{", "null", "{}", JSON.stringify({ ...valid, version: 2 }),
		JSON.stringify({ ...valid, recipientSessionId: "wrong-recipient" }),
		JSON.stringify({ ...valid, claims: {} }),
		JSON.stringify({ ...valid, claims: [binding, binding] }),
		JSON.stringify({ ...valid, claims: [{ ...binding, recipientSessionId: "wrong-recipient" }] }),
		JSON.stringify({ ...valid, claims: [{ ...binding, senderSessionId: "" }] }),
		JSON.stringify({ ...valid, claims: [{ ...binding, messageId: "invalid" }] }),
		JSON.stringify({ ...valid, claims: [{ ...binding, expiresAt: null }] }),
		JSON.stringify({ ...valid, claims: Array(coordinator.MAX_PEER_WAKE_CLAIMS + 1).fill(binding) })];
	for (const corrupt of corruptions) {
		fs.writeFileSync(ledgerPath, corrupt);
		await assert.rejects(coordinator.claimPeerWake(binding), /corrupt/i);
		assert.throws(() => coordinator.hasPeerWakeClaim(binding), /corrupt/i);
		assert.equal(fs.readFileSync(ledgerPath, "utf8"), corrupt);
	}
	fs.unlinkSync(ledgerPath);
	fs.mkdirSync(ledgerPath);
	await assert.rejects(coordinator.claimPeerWake(binding), /Unreadable or corrupt/);
	assert.throws(() => coordinator.hasPeerWakeClaim(binding), /Unreadable or corrupt/);
	fs.rmdirSync(ledgerPath);
	fs.writeFileSync(ledgerPath, JSON.stringify(valid));
	assert.equal(await coordinator.claimPeerWake(binding), false);
	assert.equal(coordinator.hasPeerWakeClaim(binding), true);
});
