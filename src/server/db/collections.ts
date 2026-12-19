import {
  Collection,
  Db,
  ObjectId,
} from "mongodb";
import { AppError } from "@/server/api/errors";
import { getDb } from "./client";

export type AppTheme = "light" | "dark" | "system";
export type TransactionKind = "expense" | "income";
export type GroupType = "trip" | "friends" | "family" | "home" | "event" | "other";
export type GroupKind = "group" | "direct";
export type GroupStatus = "active" | "archived" | "deleted";
export type MemberRole = "owner" | "admin" | "member";
export type MemberStatus = "active" | "left" | "removed";
export type SplitType = "equal" | "exact" | "percentage" | "shares";
export type LoanDirection = "lent" | "borrowed";

export interface UserDoc {
  _id: ObjectId;
  name: string;
  email: string;
  emailVerified: boolean;
  image?: string | null;
  phone?: string | null;
  phoneVerifiedAt?: Date | null;
  timezone: string;
  theme: AppTheme;
  currency: string;
  createdAt: Date;
  updatedAt: Date;
  deletedAt?: Date | null;
}

export interface SessionDoc {
  _id: ObjectId;
  userId: ObjectId;
  token: string;
  expiresAt: Date;
  ipAddress?: string | null;
  userAgent?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface RefreshTokenDoc {
  _id: ObjectId;
  userId: ObjectId;
  sessionId: ObjectId;
  familyId: ObjectId;
  tokenHash: string;
  expiresAt: Date;
  rotatedAt?: Date | null;
  revokedAt?: Date | null;
  replacedById?: ObjectId | null;
  lastUsedAt?: Date | null;
  ipAddress?: string | null;
  userAgent?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface CategoryDoc {
  _id: ObjectId;
  userId: ObjectId | null;
  kind: TransactionKind;
  name: string;
  icon: string;
  color: string;
  sortOrder: number;
  archivedAt?: Date | null;
  createdAt: Date;
}

export interface PersonalTransactionDoc {
  _id: ObjectId;
  userId: ObjectId;
  kind: TransactionKind;
  amountPaise: number;
  categoryId: ObjectId;
  txnDate: string; // YYYY-MM-DD
  note: string;
  idempotencyKey: string;
  createdAt: Date;
  updatedAt: Date;
  deletedAt?: Date | null;
}

export interface ContactDoc {
  _id: ObjectId;
  ownerId: ObjectId;
  name: string;
  phone?: string | null;
  note: string;
  createdAt: Date;
  updatedAt: Date;
  deletedAt?: Date | null;
}

export interface LoanDoc {
  _id: ObjectId;
  ownerId: ObjectId;
  contactId: ObjectId;
  direction: LoanDirection;
  principalPaise: number;
  openedOn: string;
  dueOn?: string | null;
  note: string;
  idempotencyKey: string;
  createdAt: Date;
  updatedAt: Date;
  deletedAt?: Date | null;
}

export interface LoanPaymentDoc {
  _id: ObjectId;
  loanId: ObjectId;
  amountPaise: number;
  paidOn: string;
  note: string;
  idempotencyKey: string;
  createdAt: Date;
  deletedAt?: Date | null;
}

export interface GroupDoc {
  _id: ObjectId;
  name: string;
  kind?: GroupKind;
  type: GroupType;
  emoji: string;
  description: string;
  currency: string;
  status: GroupStatus;
  startsOn?: string | null;
  endsOn?: string | null;
  createdById: ObjectId;
  createdAt: Date;
  updatedAt: Date;
  deletedAt?: Date | null;
  deletedById?: ObjectId | null;
  deletedByName?: string | null;
}

export interface GuestUserDoc {
  _id: ObjectId;
  phone: string;
  defaultName: string;
  linkedUserId?: ObjectId | null;
  linkedAt?: Date | null;
  createdByUserId: ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

export interface UserContactDoc {
  _id: ObjectId;
  ownerUserId: ObjectId;
  targetPhone?: string | null;
  targetGuestId?: ObjectId | null;
  targetUserId?: ObjectId | null;
  customName: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface GroupMemberDoc {
  _id: ObjectId;
  groupId: ObjectId;
  userId: ObjectId | null;
  guestUserId?: ObjectId | null;
  guestPhone?: string | null;
  placeholderName?: string | null;
  displayNameSnapshot: string;
  role: MemberRole;
  status: MemberStatus;
  joinedAt: Date;
  leftAt?: Date | null;
  joinedViaInviteId?: ObjectId | null;
  addedByUserId?: ObjectId | null;
}

export interface GroupInviteDoc {
  _id: ObjectId;
  groupId: ObjectId;
  tokenHash: string;
  createdById: ObjectId;
  claimMemberId?: ObjectId | null;
  expiresAt: Date;
  maxUses?: number | null;
  useCount: number;
  revokedAt?: Date | null;
  createdAt: Date;
}

export interface ExpensePayerEmbedded {
  memberId: ObjectId;
  paidPaise: number;
}

export interface ExpenseSplitEmbedded {
  memberId: ObjectId;
  owedPaise: number;
  shares?: number;
  percentBp?: number;
}

export interface ExpenseFieldChangeDoc {
  field: string;
  label: string;
  fromValue: string;
  toValue: string;
}

export interface ExpenseEditEntryDoc {
  version: number;
  editedByMemberId: ObjectId;
  editedByName: string;
  editedAt: Date;
  changes: ExpenseFieldChangeDoc[];
}

export interface ExpenseDoc {
  _id: ObjectId;
  groupId: ObjectId;
  title: string;
  totalPaise: number;
  splitType: SplitType;
  categoryId: ObjectId;
  expenseDate: string;
  note: string;
  createdById: ObjectId;
  updatedById?: ObjectId | null;
  version: number;
  idempotencyKey: string;
  payers: ExpensePayerEmbedded[];
  splits: ExpenseSplitEmbedded[];
  editHistory?: ExpenseEditEntryDoc[];
  createdAt: Date;
  updatedAt: Date;
  deletedAt?: Date | null;
}

export type SettlementStatus = "pending" | "completed" | "rejected";

export interface SettlementDoc {
  _id: ObjectId;
  groupId: ObjectId;
  fromMemberId: ObjectId;
  toMemberId: ObjectId;
  fromUserId?: ObjectId | null;
  toUserId?: ObjectId | null;
  amountPaise: number;
  note: string;
  settledOn: string;
  status?: SettlementStatus;
  rejectionReason?: string | null;
  requestedByMemberId?: ObjectId;
  respondedByMemberId?: ObjectId | null;
  respondedAt?: Date | null;
  createdById: ObjectId;
  idempotencyKey: string;
  createdAt: Date;
  updatedAt?: Date;
  deletedAt?: Date | null;
}

export interface NotificationDoc {
  _id: ObjectId;
  userId: ObjectId;
  type: string;
  title: string;
  body: string;
  groupId?: ObjectId | null;
  entityType?: string | null;
  entityId?: ObjectId | null;
  metadata?: Record<string, unknown> | null;
  readAt?: Date | null;
  createdAt: Date;
}

export interface GroupActivityDoc {
  _id: ObjectId;
  groupId: ObjectId;
  actorMemberId: ObjectId;
  action: string;
  entityType: string;
  entityId: ObjectId;
  summary: string;
  metadata?: Record<string, unknown>;
  createdAt: Date;
}

export interface IdempotencyRecordDoc {
  _id: ObjectId;
  scope: string;
  key: string;
  requestHash: string;
  responseSnapshot: unknown;
  resourceId: ObjectId;
  createdAt: Date;
  expiresAt: Date;
}

export function parseObjectId(raw: string, field = "id"): ObjectId {
  if (!ObjectId.isValid(raw)) {
    throw AppError.validation(`Invalid ${field}.`, { field });
  }
  return new ObjectId(raw);
}

export interface Collections {
  users: Collection<UserDoc>;
  sessions: Collection<SessionDoc>;
  refreshTokens: Collection<RefreshTokenDoc>;
  categories: Collection<CategoryDoc>;
  personalTransactions: Collection<PersonalTransactionDoc>;
  contacts: Collection<ContactDoc>;
  loans: Collection<LoanDoc>;
  loanPayments: Collection<LoanPaymentDoc>;
  groups: Collection<GroupDoc>;
  groupMembers: Collection<GroupMemberDoc>;
  groupInvites: Collection<GroupInviteDoc>;
  expenses: Collection<ExpenseDoc>;
  settlements: Collection<SettlementDoc>;
  notifications: Collection<NotificationDoc>;
  groupActivities: Collection<GroupActivityDoc>;
  idempotencyRecords: Collection<IdempotencyRecordDoc>;
  guestUsers: Collection<GuestUserDoc>;
  userContacts: Collection<UserContactDoc>;
}

export function collectionsFromDb(db: Db): Collections {
  return {
    users: db.collection<UserDoc>("users"),
    sessions: db.collection<SessionDoc>("sessions"),
    refreshTokens: db.collection<RefreshTokenDoc>("refreshTokens"),
    categories: db.collection<CategoryDoc>("categories"),
    personalTransactions: db.collection<PersonalTransactionDoc>("personalTransactions"),
    contacts: db.collection<ContactDoc>("contacts"),
    loans: db.collection<LoanDoc>("loans"),
    loanPayments: db.collection<LoanPaymentDoc>("loanPayments"),
    groups: db.collection<GroupDoc>("groups"),
    groupMembers: db.collection<GroupMemberDoc>("groupMembers"),
    groupInvites: db.collection<GroupInviteDoc>("groupInvites"),
    expenses: db.collection<ExpenseDoc>("expenses"),
    settlements: db.collection<SettlementDoc>("settlements"),
    notifications: db.collection<NotificationDoc>("notifications"),
    groupActivities: db.collection<GroupActivityDoc>("groupActivities"),
    idempotencyRecords: db.collection<IdempotencyRecordDoc>("idempotencyRecords"),
    guestUsers: db.collection<GuestUserDoc>("guestUsers"),
    userContacts: db.collection<UserContactDoc>("userContacts"),
  };
}

export async function getCollections(): Promise<Collections> {
  const db = await getDb();
  return collectionsFromDb(db);
}
