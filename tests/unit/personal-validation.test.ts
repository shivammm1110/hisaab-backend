import { describe, expect, it } from "vitest";
import { ObjectId } from "mongodb";
import { getYearMonthBounds, isValidYearMonth } from "@/lib/dates";
import { hashRequestPayload } from "@/server/repositories/idempotency.repository";
import {
  decodePersonalTxCursor,
  encodePersonalTxCursor,
} from "@/server/repositories/personal-transaction.repository";
import {
  createCategorySchema,
  createPersonalTransactionSchema,
  listPersonalTransactionsQuerySchema,
} from "@/validation/personal";

describe("Personal expense date, cursor & canonical hash utilities", () => {
  it("validates YYYY-MM and computes accurate calendar bounds including leap years", () => {
    expect(isValidYearMonth("2026-12")).toBe(true);
    expect(isValidYearMonth("2026-13")).toBe(false);
    expect(isValidYearMonth("2026-00")).toBe(false);

    expect(getYearMonthBounds("2026-02")).toEqual({
      startDate: "2026-02-01",
      endDate: "2026-02-28",
    });
    expect(getYearMonthBounds("2024-02")).toEqual({
      startDate: "2024-02-01",
      endDate: "2024-02-29",
    });
    expect(() => getYearMonthBounds("2026-99")).toThrow();
  });

  it("roundtrips stable personal transaction cursors and rejects invalid ones", () => {
    const id = new ObjectId();
    const token = encodePersonalTxCursor("2026-12-11", id);
    const decoded = decodePersonalTxCursor(token);

    expect(decoded.txnDate).toBe("2026-12-11");
    expect(decoded.id.toHexString()).toBe(id.toHexString());

    expect(() => decodePersonalTxCursor("not-valid-base64!")).toThrow();
    const badDateCursor = Buffer.from(
      JSON.stringify({ d: "2026-02-30", id: id.toHexString() }),
      "utf8",
    ).toString("base64url");
    expect(() => decodePersonalTxCursor(badDateCursor)).toThrow();
  });

  it("produces order-invariant SHA-256 canonical hashes", () => {
    const h1 = hashRequestPayload({
      kind: "expense",
      amountPaise: 50000,
      note: "Lunch",
      meta: { a: 1, b: 2 },
    });
    const h2 = hashRequestPayload({
      meta: { b: 2, a: 1 },
      note: "Lunch",
      amountPaise: 50000,
      kind: "expense",
    });
    const h3 = hashRequestPayload({
      kind: "expense",
      amountPaise: 50001,
      note: "Lunch",
      meta: { a: 1, b: 2 },
    });

    expect(h1).toBe(h2);
    expect(h1).not.toBe(h3);
  });
});

describe("Personal expenses Zod validation schemas", () => {
  const validCatId = new ObjectId().toHexString();

  it("enforces strict category fields and hex colors", () => {
    expect(
      createCategorySchema.safeParse({
        kind: "expense",
        name: "Coffee",
        icon: "coffee",
        color: "#6741C8",
      }).success,
    ).toBe(true);

    expect(
      createCategorySchema.safeParse({
        kind: "expense",
        name: "Coffee",
        color: "purple",
      }).success,
    ).toBe(false);

    expect(
      createCategorySchema.safeParse({
        kind: "expense",
        name: "Coffee",
        userId: validCatId,
      }).success,
    ).toBe(false);
  });

  it("enforces integer paise range, valid calendar dates, and strict keys", () => {
    expect(
      createPersonalTransactionSchema.safeParse({
        kind: "expense",
        amountPaise: 25050,
        categoryId: validCatId,
        txnDate: "2026-12-11",
        note: "Metro card recharge",
      }).success,
    ).toBe(true);

    expect(
      createPersonalTransactionSchema.safeParse({
        kind: "expense",
        amountPaise: 250.5,
        categoryId: validCatId,
        txnDate: "2026-12-11",
      }).success,
    ).toBe(false);

    expect(
      createPersonalTransactionSchema.safeParse({
        kind: "expense",
        amountPaise: 0,
        categoryId: validCatId,
        txnDate: "2026-12-11",
      }).success,
    ).toBe(false);

    expect(
      createPersonalTransactionSchema.safeParse({
        kind: "expense",
        amountPaise: 1000000001,
        categoryId: validCatId,
        txnDate: "2026-12-11",
      }).success,
    ).toBe(false);

    expect(
      createPersonalTransactionSchema.safeParse({
        kind: "expense",
        amountPaise: 1000,
        categoryId: validCatId,
        txnDate: "2026-02-29",
      }).success,
    ).toBe(false);

    expect(
      createPersonalTransactionSchema.safeParse({
        kind: "expense",
        amountPaise: 1000,
        categoryId: validCatId,
        txnDate: "2026-12-11",
        userId: validCatId,
      }).success,
    ).toBe(false);
  });

  it("rejects conflicting date filters and excessive limits", () => {
    expect(
      listPersonalTransactionsQuerySchema.safeParse({
        month: "2026-12",
        startDate: "2026-12-01",
      }).success,
    ).toBe(false);

    expect(
      listPersonalTransactionsQuerySchema.safeParse({
        startDate: "2026-12-15",
        endDate: "2026-12-01",
      }).success,
    ).toBe(false);

    expect(
      listPersonalTransactionsQuerySchema.safeParse({
        limit: "101",
      }).success,
    ).toBe(false);
  });
});
