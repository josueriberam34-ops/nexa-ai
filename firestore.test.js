const {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
} = require("@firebase/rules-unit-testing");
const { test, before, after, beforeEach } = require("node:test");
const fs = require("node:fs");

let testEnv;
const PROJECT_ID = process.env.GCP_PROJECT || "demo-no-project";
const ALICE_UID = "alice_123";
const BOB_UID = "bob_456";

const [emulatorHost, emulatorPortStr] = (
  process.env.FIRESTORE_EMULATOR_HOST || "127.0.0.1:8085"
).split(":");
const emulatorPort = parseInt(emulatorPortStr, 10);

function validPreferencesPayload(uid, now = new Date(Date.now() - 2000)) {
  return {
    userId: uid,
    displayName: "Josue",
    responseStyle: "concise",
    language: "Español",
    tone: "professional",
    customInstructions: "Responde directo al punto.",
    modelMode: "balanced",
    createdAt: now,
    updatedAt: now,
  };
}

function validMemoryPayload(uid, now = new Date(Date.now() - 2000)) {
  return {
    userId: uid,
    content: "Prefiero respuestas breves con ejemplos en Kotlin.",
    category: "PREFERENCE",
    active: true,
    authorizedByUser: true,
    sourceLabel: "Autorizado en chat",
    createdAt: now,
    updatedAt: now,
  };
}

function validConversationPayload(uid, now = new Date(Date.now() - 2000)) {
  return {
    userId: uid,
    title: "Arquitectura Android",
    lastMessagePreview: "Prefiero respuestas breves...",
    messageCount: 2,
    createdAt: now,
    updatedAt: now,
  };
}

function validMessagePayload(
  uid,
  conversationId,
  role = "user",
  now = new Date(Date.now() - 1000)
) {
  return {
    userId: uid,
    conversationId,
    role,
    text: "Hola NEXA, resume mis preferencias.",
    memoriesUsedCount: role === "model" ? 1 : 0,
    modelUsed: role === "model" ? "gemini-4-hydrogen" : "",
    latencyMs: role === "model" ? 840 : 0,
    createdAt: now,
  };
}

before(async () => {
  const rules = fs.readFileSync("./firestore.rules", "utf8");
  testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      rules,
      host: emulatorHost,
      port: emulatorPort,
    },
  });
});

after(async () => {
  if (testEnv) {
    await testEnv.cleanup();
  }
});

beforeEach(async () => {
  if (testEnv) {
    await testEnv.clearFirestore();
  }
});

test("Unauthenticated user cannot read or write preferences, memories, or conversations", async () => {
  const unauthDb = testEnv.unauthenticatedContext().firestore();
  await assertFails(unauthDb.collection("users").doc(ALICE_UID).get());
  await assertFails(
    unauthDb.collection("users").doc(ALICE_UID).set(validPreferencesPayload(ALICE_UID))
  );
  await assertFails(
    unauthDb.collection("users").doc(ALICE_UID).collection("memories").get()
  );
  await assertFails(
    unauthDb
      .collection("users")
      .doc(ALICE_UID)
      .collection("memories")
      .doc("mem_1")
      .set(validMemoryPayload(ALICE_UID))
  );
  await assertFails(
    unauthDb.collection("users").doc(ALICE_UID).collection("conversations").get()
  );
});

test("Owner can create, read, and partially update preferences; immutable & invalid writes fail", async () => {
  const aliceDb = testEnv.authenticatedContext(ALICE_UID).firestore();
  const userRef = aliceDb.collection("users").doc(ALICE_UID);

  await assertSucceeds(userRef.set(validPreferencesPayload(ALICE_UID)));
  await assertSucceeds(userRef.get());

  await assertSucceeds(
    userRef.update({
      responseStyle: "detailed",
      modelMode: "turbo",
      updatedAt: new Date(Date.now() - 500),
    })
  );

  // Reject immutable createdAt modification
  await assertFails(
    userRef.update({
      createdAt: new Date(Date.now() - 100),
      updatedAt: new Date(Date.now() - 100),
    })
  );

  // Reject future timestamp
  await assertFails(
    userRef.update({
      updatedAt: new Date(Date.now() + 60000),
    })
  );

  // Reject shadow/ghost field
  await assertFails(
    userRef.update({
      isAdmin: true,
      updatedAt: new Date(Date.now() - 500),
    })
  );
});

test("Owner can CRUD authorized memories; unauthorized or tampered memories fail", async () => {
  const aliceDb = testEnv.authenticatedContext(ALICE_UID).firestore();
  const memCollection = aliceDb
    .collection("users")
    .doc(ALICE_UID)
    .collection("memories");

  // List empty memories collection succeeds
  await assertSucceeds(memCollection.orderBy("updatedAt", "desc").get());

  // Create valid authorized memory (NO @DocumentId id field)
  await assertSucceeds(memCollection.doc("mem_1").set(validMemoryPayload(ALICE_UID)));

  // Reject memory with authorizedByUser: false (must require explicit authorization)
  await assertFails(
    memCollection.doc("mem_unauth").set({
      ...validMemoryPayload(ALICE_UID),
      authorizedByUser: false,
    })
  );

  // Reject memory including redundant "id" field
  await assertFails(
    memCollection.doc("mem_id_leak").set({
      ...validMemoryPayload(ALICE_UID),
      id: "mem_id_leak",
    })
  );

  // Partial update allowed fields
  await assertSucceeds(
    memCollection.doc("mem_1").update({
      content: "Prefiero respuestas ultra concisas en Kotlin.",
      category: "PROJECT",
      active: false,
      sourceLabel: "Editado por usuario",
      updatedAt: new Date(Date.now() - 500),
    })
  );

  // Delete allowed for owner
  await assertSucceeds(memCollection.doc("mem_1").delete());
});

test("Cross-user isolation blocks Bob from reading or writing Alice data", async () => {
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const adminDb = ctx.firestore();
    await adminDb
      .collection("users")
      .doc(ALICE_UID)
      .set(validPreferencesPayload(ALICE_UID));
    await adminDb
      .collection("users")
      .doc(ALICE_UID)
      .collection("memories")
      .doc("mem_alice")
      .set(validMemoryPayload(ALICE_UID));
    await adminDb
      .collection("users")
      .doc(ALICE_UID)
      .collection("conversations")
      .doc("conv_alice")
      .set(validConversationPayload(ALICE_UID));
  });

  const bobDb = testEnv.authenticatedContext(BOB_UID).firestore();
  await assertFails(bobDb.collection("users").doc(ALICE_UID).get());
  await assertFails(
    bobDb.collection("users").doc(ALICE_UID).collection("memories").get()
  );
  await assertFails(
    bobDb
      .collection("users")
      .doc(ALICE_UID)
      .collection("memories")
      .doc("mem_alice")
      .update({ content: "Hijacked", updatedAt: new Date(Date.now() - 500) })
  );
  await assertFails(
    bobDb
      .collection("users")
      .doc(ALICE_UID)
      .collection("memories")
      .doc("mem_alice")
      .delete()
  );
  await assertFails(
    bobDb.collection("users").doc(ALICE_UID).collection("conversations").get()
  );
});

test("Conversations and messages enforce parent existence and immutability", async () => {
  const aliceDb = testEnv.authenticatedContext(ALICE_UID).firestore();
  const convRef = aliceDb
    .collection("users")
    .doc(ALICE_UID)
    .collection("conversations")
    .doc("conv_1");
  const msgRef = convRef.collection("messages").doc("msg_1");

  // Orphan message without parent conversation must fail
  await assertFails(msgRef.set(validMessagePayload(ALICE_UID, "conv_1", "user")));

  // Batch creating conversation + first message succeeds via existsAfter()
  const batch = aliceDb.batch();
  batch.set(convRef, validConversationPayload(ALICE_UID));
  batch.set(msgRef, validMessagePayload(ALICE_UID, "conv_1", "user"));
  await assertSucceeds(batch.commit());

  // Listing messages succeeds for owner
  await assertSucceeds(convRef.collection("messages").orderBy("createdAt", "asc").get());

  // Message update is forbidden (messages are immutable)
  await assertFails(msgRef.update({ text: "Tampered" }));

  // Conversation delete succeeds for owner
  await assertSucceeds(msgRef.delete());
  await assertSucceeds(convRef.delete());
});
