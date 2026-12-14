import { describe, expect, it } from "vitest";
import { ObjectId } from "mongodb";
import { normalizePhoneNumber, tryNormalizePhoneNumber } from "@/domain/phone";
import {
  searchUserByPhoneQuerySchema,
  updateProfileSchema,
} from "@/validation/auth";
import { addGroupMemberSchema, createGroupSchema } from "@/validation/group";

describe("Phone normalization, user search & direct member Zod validation", () => {
  it("normalizes Indian and international phone numbers consistently", () => {
    expect(tryNormalizePhoneNumber("9876543210")).toBe("+919876543210");
    expect(tryNormalizePhoneNumber("+91 98765 43210")).toBe("+919876543210");
    expect(tryNormalizePhoneNumber("09876543210")).toBe("+919876543210");
    expect(tryNormalizePhoneNumber("91-98765-43210")).toBe("+919876543210");
    expect(tryNormalizePhoneNumber("0091 9876543210")).toBe("+919876543210");
    expect(tryNormalizePhoneNumber("+1 (415) 555-2671")).toBe("+14155552671");

    expect(tryNormalizePhoneNumber("")).toBeNull();
    expect(tryNormalizePhoneNumber("abc1234567")).toBeNull();
    expect(tryNormalizePhoneNumber("12345")).toBeNull();
    expect(() => normalizePhoneNumber("12345")).toThrowError(/valid mobile/i);
  });

  it("validates phone search, profile phone update, and group member schemas", () => {
    expect(
      searchUserByPhoneQuerySchema.parse({ phone: "98765 43210" }),
    ).toEqual({ phone: "+919876543210" });
    expect(
      searchUserByPhoneQuerySchema.safeParse({ phone: "123" }).success,
    ).toBe(false);

    expect(updateProfileSchema.parse({ phone: "09876543210" })).toEqual({
      phone: "+919876543210",
    });

    const uid = new ObjectId().toHexString();
    expect(
      createGroupSchema.parse({
        name: "Roadtrip",
        memberUserIds: [uid],
      }).memberUserIds,
    ).toEqual([uid]);

    expect(addGroupMemberSchema.safeParse({ userId: uid }).success).toBe(true);
    expect(addGroupMemberSchema.safeParse({ name: "Vikram" }).success).toBe(
      true,
    );
    expect(addGroupMemberSchema.safeParse({}).success).toBe(false);
  });
});
