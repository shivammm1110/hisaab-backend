import { Db } from "mongodb";

/**
 * Idempotently creates all required MongoDB indexes per Blueprint Section D6.
 */
export async function ensureIndexes(db: Db): Promise<void> {
  await Promise.all([
    // 1. users (shared with Better Auth usePlural: true)
    db.collection("users").createIndex(
      { email: 1 },
      {
        name: "user_email_unique",
        unique: true,
        partialFilterExpression: { email: { $type: "string" } },
      },
    ),
    db.collection("users").createIndex(
      { phone: 1 },
      {
        name: "user_phone_unique",
        unique: true,
        partialFilterExpression: { phone: { $type: "string" } },
      },
    ),

    // 2. categories
    db.collection("categories").createIndex(
      { userId: 1, kind: 1, name: 1 },
      {
        name: "categories_user_unique",
        unique: true,
        partialFilterExpression: { userId: { $type: "objectId" } },
      },
    ),
    db.collection("categories").createIndex(
      { kind: 1, name: 1 },
      {
        name: "categories_system_unique",
        unique: true,
        partialFilterExpression: { userId: { $type: "null" } },
      },
    ),

    // 3. personalTransactions
    db.collection("personalTransactions").createIndex(
      { userId: 1, txnDate: -1, _id: -1 },
      { name: "ptx_user_date" },
    ),
    db.collection("personalTransactions").createIndex(
      { userId: 1, categoryId: 1, txnDate: -1 },
      { name: "ptx_user_cat_date" },
    ),

    // 4. contacts
    db.collection("contacts").createIndex(
      { ownerId: 1, name: 1 },
      { name: "contacts_owner_name" },
    ),

    // 5. loans & 6. loanPayments
    db.collection("loans").createIndex(
      { ownerId: 1, contactId: 1 },
      { name: "loans_owner_contact" },
    ),
    db.collection("loans").createIndex(
      { ownerId: 1, dueOn: 1 },
      { name: "loans_owner_due" },
    ),
    db.collection("loanPayments").createIndex(
      { loanId: 1, paidOn: 1 },
      { name: "loan_payments_loan_date" },
    ),

    // 7. groups
    db.collection("groups").createIndex(
      { deletedAt: 1, status: 1, updatedAt: -1 },
      { name: "groups_status_updated" },
    ),

    // 8. groupMembers
    db.collection("groupMembers").createIndex(
      { groupId: 1, status: 1 },
      { name: "gm_group_status" },
    ),
    db.collection("groupMembers").createIndex(
      { userId: 1, status: 1 },
      { name: "gm_user_status" },
    ),
    db.collection("groupMembers").createIndex(
      { groupId: 1, userId: 1 },
      {
        name: "gm_group_user_unique",
        unique: true,
        partialFilterExpression: { userId: { $type: "objectId" } },
      },
    ),
    db.collection("groupMembers").createIndex(
      { groupId: 1 },
      {
        name: "gm_single_active_owner",
        unique: true,
        partialFilterExpression: { role: "owner", status: "active" },
      },
    ),

    // 9. groupInvites
    db.collection("groupInvites").createIndex(
      { tokenHash: 1 },
      { name: "invites_token_unique", unique: true },
    ),
    db.collection("groupInvites").createIndex(
      { groupId: 1, expiresAt: 1 },
      { name: "invites_group_expiry" },
    ),

    // 10. expenses
    db.collection("expenses").createIndex(
      { groupId: 1, idempotencyKey: 1 },
      { name: "expenses_group_idempotency_unique", unique: true },
    ),
    db.collection("expenses").createIndex(
      { groupId: 1, deletedAt: 1, expenseDate: -1, _id: -1 },
      { name: "expenses_group_date" },
    ),
    db.collection("expenses").createIndex(
      { groupId: 1, "payers.memberId": 1 },
      { name: "expenses_payers_member" },
    ),
    db.collection("expenses").createIndex(
      { groupId: 1, "splits.memberId": 1 },
      { name: "expenses_splits_member" },
    ),
    db.collection("expenses").createIndex(
      { "payers.memberId": 1, deletedAt: 1, expenseDate: 1 },
      { name: "expenses_payers_user_date" },
    ),

    // 11. settlements
    db.collection("settlements").createIndex(
      { groupId: 1, idempotencyKey: 1 },
      { name: "settlements_group_idempotency_unique", unique: true },
    ),
    db.collection("settlements").createIndex(
      { groupId: 1, deletedAt: 1, settledOn: -1 },
      { name: "settlements_group_date" },
    ),
    db.collection("settlements").createIndex(
      { fromMemberId: 1, deletedAt: 1 },
      { name: "settlements_from_member" },
    ),
    db.collection("settlements").createIndex(
      { toMemberId: 1, deletedAt: 1 },
      { name: "settlements_to_member" },
    ),
    db.collection("settlements").createIndex(
      { groupId: 1, status: 1, deletedAt: 1 },
      { name: "settlements_group_status" },
    ),
    db.collection("settlements").createIndex(
      { toMemberId: 1, status: 1, deletedAt: 1, settledOn: 1 },
      { name: "settlements_to_status_date" },
    ),
    db.collection("settlements").createIndex(
      { groupId: 1, fromMemberId: 1, toMemberId: 1 },
      {
        name: "settlements_unique_active_pending",
        unique: true,
        partialFilterExpression: { status: "pending", deletedAt: null },
      },
    ),

    // 12. notifications
    db.collection("notifications").createIndex(
      { userId: 1, readAt: 1, createdAt: -1 },
      { name: "notifications_user_read_created" },
    ),

    // 13. groupActivities
    db.collection("groupActivities").createIndex(
      { groupId: 1, createdAt: -1 },
      { name: "group_activities_group_created" },
    ),

    // 14. idempotencyRecords
    db.collection("idempotencyRecords").createIndex(
      { scope: 1, key: 1 },
      { name: "idempotency_scope_key_unique", unique: true },
    ),

    // 15. Better Auth support collections (pre-built to avoid runtime DDL races)
    db.collection("sessions").createIndex(
      { token: 1 },
      { name: "sessions_token_uidx", unique: true },
    ),
    db.collection("sessions").createIndex(
      { userId: 1 },
      { name: "sessions_userId_idx" },
    ),
    db.collection("refreshTokens").createIndex(
      { tokenHash: 1 },
      { name: "refresh_tokens_hash_unique", unique: true },
    ),
    db.collection("refreshTokens").createIndex(
      { userId: 1, revokedAt: 1 },
      { name: "refresh_tokens_user_revoked" },
    ),
    db.collection("refreshTokens").createIndex(
      { sessionId: 1 },
      { name: "refresh_tokens_session" },
    ),
    db.collection("refreshTokens").createIndex(
      { familyId: 1 },
      { name: "refresh_tokens_family" },
    ),
    db.collection("refreshTokens").createIndex(
      { expiresAt: 1 },
      { name: "refresh_tokens_expires_ttl", expireAfterSeconds: 0 },
    ),
    db.collection("accounts").createIndex(
      { userId: 1 },
      { name: "accounts_userId_idx" },
    ),
    db.collection("verifications").createIndex(
      { identifier: 1 },
      { name: "verifications_identifier_idx" },
    ),

    // 16. guestUsers & userContacts & guest groupMembers lookups
    db.collection("guestUsers").createIndex(
      { phone: 1 },
      { name: "guest_users_phone_unique", unique: true },
    ),
    db.collection("userContacts").createIndex(
      { ownerUserId: 1, targetPhone: 1 },
      {
        name: "user_contacts_owner_phone_unique",
        unique: true,
        partialFilterExpression: { targetPhone: { $type: "string" } },
      },
    ),
    db.collection("userContacts").createIndex(
      { ownerUserId: 1, targetUserId: 1 },
      {
        name: "user_contacts_owner_user_unique",
        unique: true,
        partialFilterExpression: { targetUserId: { $type: "objectId" } },
      },
    ),
    db.collection("groupMembers").createIndex(
      { guestUserId: 1 },
      {
        name: "gm_guest_user",
        partialFilterExpression: { guestUserId: { $type: "objectId" } },
      },
    ),
    db.collection("groupMembers").createIndex(
      { guestPhone: 1 },
      {
        name: "gm_guest_phone",
        partialFilterExpression: { guestPhone: { $type: "string" } },
      },
    ),
  ]);
}
