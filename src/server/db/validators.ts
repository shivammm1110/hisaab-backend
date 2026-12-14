import { Db } from "mongodb";

const MONEY_INT_SCHEMA = {
  bsonType: ["int", "long", "double"],
  minimum: 1,
  maximum: 1000000000,
};

const VALIDATOR_SPECS: Array<{
  collection: string;
  validator: Record<string, unknown>;
}> = [
  {
    collection: "personalTransactions",
    validator: {
      $jsonSchema: {
        bsonType: "object",
        required: ["userId", "kind", "amountPaise", "categoryId", "txnDate", "idempotencyKey"],
        properties: {
          userId: { bsonType: "objectId" },
          kind: { enum: ["expense", "income"] },
          amountPaise: MONEY_INT_SCHEMA,
          categoryId: { bsonType: "objectId" },
          txnDate: { bsonType: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
          deletedAt: { bsonType: ["date", "null"] },
        },
      },
    },
  },
  {
    collection: "loans",
    validator: {
      $jsonSchema: {
        bsonType: "object",
        required: ["ownerId", "contactId", "direction", "principalPaise", "openedOn", "idempotencyKey"],
        properties: {
          ownerId: { bsonType: "objectId" },
          contactId: { bsonType: "objectId" },
          direction: { enum: ["lent", "borrowed"] },
          principalPaise: MONEY_INT_SCHEMA,
          openedOn: { bsonType: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
          deletedAt: { bsonType: ["date", "null"] },
        },
      },
    },
  },
  {
    collection: "loanPayments",
    validator: {
      $jsonSchema: {
        bsonType: "object",
        required: ["loanId", "amountPaise", "paidOn", "idempotencyKey"],
        properties: {
          loanId: { bsonType: "objectId" },
          amountPaise: MONEY_INT_SCHEMA,
          paidOn: { bsonType: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
          deletedAt: { bsonType: ["date", "null"] },
        },
      },
    },
  },
  {
    collection: "groupMembers",
    validator: {
      $jsonSchema: {
        bsonType: "object",
        required: ["groupId", "role", "status", "joinedAt"],
        properties: {
          groupId: { bsonType: "objectId" },
          userId: { bsonType: ["objectId", "null"] },
          role: { enum: ["owner", "admin", "member"] },
          status: { enum: ["active", "left", "removed"] },
        },
      },
    },
  },
  {
    collection: "expenses",
    validator: {
      $jsonSchema: {
        bsonType: "object",
        required: [
          "groupId",
          "title",
          "totalPaise",
          "splitType",
          "categoryId",
          "expenseDate",
          "version",
          "idempotencyKey",
          "payers",
          "splits",
        ],
        properties: {
          groupId: { bsonType: "objectId" },
          totalPaise: MONEY_INT_SCHEMA,
          splitType: { enum: ["equal", "exact", "percentage", "shares"] },
          expenseDate: { bsonType: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
          version: { bsonType: ["int", "long"], minimum: 1 },
          deletedAt: { bsonType: ["date", "null"] },
          payers: {
            bsonType: "array",
            minItems: 1,
            items: {
              bsonType: "object",
              required: ["memberId", "paidPaise"],
              properties: {
                memberId: { bsonType: "objectId" },
                paidPaise: MONEY_INT_SCHEMA,
              },
            },
          },
          splits: {
            bsonType: "array",
            minItems: 1,
            items: {
              bsonType: "object",
              required: ["memberId", "owedPaise"],
              properties: {
                memberId: { bsonType: "objectId" },
                owedPaise: {
                  bsonType: ["int", "long", "double"],
                  minimum: 0,
                  maximum: 1000000000,
                },
              },
            },
          },
        },
      },
    },
  },
  {
    collection: "settlements",
    validator: {
      $jsonSchema: {
        bsonType: "object",
        required: [
          "groupId",
          "fromMemberId",
          "toMemberId",
          "amountPaise",
          "settledOn",
          "idempotencyKey",
        ],
        properties: {
          groupId: { bsonType: "objectId" },
          fromMemberId: { bsonType: "objectId" },
          toMemberId: { bsonType: "objectId" },
          amountPaise: MONEY_INT_SCHEMA,
          settledOn: { bsonType: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
          status: { enum: ["pending", "completed", "rejected"] },
          deletedAt: { bsonType: ["date", "null"] },
        },
      },
    },
  },
];

export async function ensureValidators(db: Db): Promise<void> {
  const existing = await db.listCollections({}, { nameOnly: true }).toArray();
  const names = new Set(existing.map((c) => c.name));

  for (const spec of VALIDATOR_SPECS) {
    if (!names.has(spec.collection)) {
      await db.createCollection(spec.collection, {
        validator: spec.validator,
        validationLevel: "strict",
        validationAction: "error",
      });
    } else {
      await db.command({
        collMod: spec.collection,
        validator: spec.validator,
        validationLevel: "strict",
        validationAction: "error",
      });
    }
  }
}
