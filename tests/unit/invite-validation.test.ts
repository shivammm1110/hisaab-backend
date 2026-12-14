import { describe, expect, it } from "vitest";
import { ObjectId } from "mongodb";
import { GroupInviteDoc } from "@/server/db/collections";
import {
  generateInviteToken,
  hashInviteToken,
} from "@/server/repositories/invite.repository";
import {
  acceptInviteSchema,
  computeInviteFlags,
  createInviteSchema,
  inviteTokenSchema,
} from "@/validation/invite";

describe("Module M6: Invitation hashing, lifecycle flags & Zod validation", () => {
  it("generates high-entropy URL-safe tokens and stores only deterministic SHA-256 hashes", () => {
    const first = generateInviteToken();
    const second = generateInviteToken();

    expect(first.rawToken.length).toBeGreaterThanOrEqual(40);
    expect(first.rawToken).not.toBe(second.rawToken);
    expect(first.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(first.tokenHash).not.toBe(first.rawToken);
    expect(hashInviteToken(`  ${first.rawToken}  `)).toBe(first.tokenHash);
  });

  it("computes invite usability flags accurately across expiry, revocation, and maxUses", () => {
    const now = new Date("2026-12-12T12:00:00.000Z");
    const base: GroupInviteDoc = {
      _id: new ObjectId(),
      groupId: new ObjectId(),
      tokenHash: "a".repeat(64),
      createdById: new ObjectId(),
      claimMemberId: null,
      expiresAt: new Date("2026-12-19T12:00:00.000Z"),
      maxUses: null,
      useCount: 2,
      revokedAt: null,
      createdAt: new Date("2026-12-12T10:00:00.000Z"),
    };

    expect(computeInviteFlags(base, now)).toEqual({
      isExpired: false,
      isRevoked: false,
      isUsedUp: false,
      isUsable: true,
    });

    expect(
      computeInviteFlags({ ...base, revokedAt: new Date(now.getTime() - 1) }, now),
    ).toEqual({
      isExpired: false,
      isRevoked: true,
      isUsedUp: false,
      isUsable: false,
    });

    expect(
      computeInviteFlags({ ...base, expiresAt: new Date(now.getTime() - 1) }, now),
    ).toEqual({
      isExpired: true,
      isRevoked: false,
      isUsedUp: false,
      isUsable: false,
    });

    expect(
      computeInviteFlags({ ...base, maxUses: 2, useCount: 2 }, now),
    ).toEqual({
      isExpired: false,
      isRevoked: false,
      isUsedUp: true,
      isUsable: false,
    });
  });

  it("validates strict M6 Zod schemas", () => {
    expect(createInviteSchema.parse({})).toEqual({
      expiryDays: 7,
      singleUse: false,
    });

    expect(
      createInviteSchema.safeParse({ expiryDays: 0 }).success,
    ).toBe(false);
    expect(
      createInviteSchema.safeParse({ expiryDays: 31 }).success,
    ).toBe(false);
    expect(
      createInviteSchema.safeParse({
        expiryDays: 7,
        claimMemberId: "not-an-object-id",
      }).success,
    ).toBe(false);
    expect(
      createInviteSchema.safeParse({
        expiryDays: 7,
        extra: true,
      }).success,
    ).toBe(false);

    expect(acceptInviteSchema.parse({})).toEqual({});
    expect(
      acceptInviteSchema.safeParse({
        claimMemberId: new ObjectId().toHexString(),
      }).success,
    ).toBe(true);

    expect(inviteTokenSchema.safeParse("short").success).toBe(false);
  });
});
