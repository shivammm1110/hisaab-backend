import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ObjectId } from "mongodb";
import type { GroupDetailDto } from "@/validation/group";
import type {
  AcceptInviteResultDto,
  CreatedInviteDto,
  GroupInviteDto,
  InvitePreviewDto,
} from "@/validation/invite";
import { apiReq, registerAndSignInUser } from "../helpers/auth-test-helper";
import {
  startTestMongoHarness,
  TestMongoHarness,
} from "../helpers/mongo-test-env";

describe("Module M6: Invitations", () => {
  let harness: TestMongoHarness;

  beforeAll(async () => {
    harness = await startTestMongoHarness();
  });

  afterAll(async () => {
    await harness.cleanup();
  });

  beforeEach(async () => {
    await harness.resetCollections();
  });

  it("manages hashed invite links, public vs authenticated preview privacy, placeholder claims, single-use caps, expiry, revocation & archived rules", async () => {
    const owner = await registerAndSignInUser({
      name: "Aarav",
      email: "aarav.m6@example.com",
    });
    const alice = await registerAndSignInUser({
      name: "Alice",
      email: "alice.m6@example.com",
    });
    const bob = await registerAndSignInUser({
      name: "Bob",
      email: "bob.m6@example.com",
    });
    const carol = await registerAndSignInUser({
      name: "Carol",
      email: "carol.m6@example.com",
    });

    const groupRes = await apiReq("/api/v1/groups", "POST", {
        cookie: owner.cookie,
        body: {
          name: "Spiti Expedition",
          type: "trip",
          placeholderMemberNames: ["Vikram", "Ananya"],
        },
      });
    expect(groupRes.status).toBe(201);
    const detail = ((await groupRes.json()) as { data: GroupDetailDto }).data;
    const groupId = detail.group.id;
    const vikramId = detail.members.find((m) => m.displayName === "Vikram")!.id;
    const ananyaId = detail.members.find((m) => m.displayName === "Ananya")!.id;

    // 1. Non-member receives 404 on group invite endpoints
    expect(
      (
        await apiReq(`/api/v1/groups/${groupId}/invites`, "GET", {
            cookie: alice.cookie,
          })
      ).status,
    ).toBe(404);

    // 2. Owner creates open multi-use invite (tokenHash only stored in DB)
    const createOpenRes = await apiReq(`/api/v1/groups/${groupId}/invites`, "POST", {
        cookie: owner.cookie,
        body: { expiryDays: 7, singleUse: false },
      });
    expect(createOpenRes.status).toBe(201);
    const openCreated = ((await createOpenRes.json()) as {
      data: CreatedInviteDto;
    }).data;
    expect(openCreated.rawToken.length).toBeGreaterThanOrEqual(40);
    expect(openCreated.invite.maxUses).toBeNull();
    expect(openCreated.invite.isUsable).toBe(true);
    expect("tokenHash" in openCreated.invite).toBe(false);

    const dbInvite = await harness.db
      .collection("groupInvites")
      .findOne({ _id: new ObjectId(openCreated.invite.id) });
    expect(dbInvite?.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(dbInvite?.tokenHash).not.toBe(openCreated.rawToken);

    // 3. Anonymous preview does NOT expose unclaimedPlaceholder names
    const anonPreviewRes = await apiReq(`/api/v1/invites/${openCreated.rawToken}`, "GET");
    expect(anonPreviewRes.status).toBe(200);
    const anonPreview = ((await anonPreviewRes.json()) as {
      data: InvitePreviewDto;
    }).data;
    expect(anonPreview.groupName).toBe("Spiti Expedition");
    expect(anonPreview.inviterName).toBe("Aarav");
    expect(anonPreview.activeMemberCount).toBe(3);
    expect(anonPreview.isUsable).toBe(true);
    expect(anonPreview.isAlreadyMember).toBe(false);
    expect(anonPreview.unclaimedPlaceholders).toEqual([]);

    // 4. Signed-in non-member preview shows claimable placeholders
    const alicePreviewRes = await apiReq(`/api/v1/invites/${openCreated.rawToken}`, "GET", {
        cookie: alice.cookie,
      });
    expect(alicePreviewRes.status).toBe(200);
    const alicePreview = ((await alicePreviewRes.json()) as {
      data: InvitePreviewDto;
    }).data;
    expect(alicePreview.unclaimedPlaceholders).toHaveLength(2);

    // 5. Alice accepts & claims placeholder "Vikram"
    const aliceAcceptRes = await apiReq(`/api/v1/invites/${openCreated.rawToken}/accept`, "POST", {
        cookie: alice.cookie,
        body: { claimMemberId: vikramId },
      });
    expect(aliceAcceptRes.status).toBe(200);
    const aliceAccept = ((await aliceAcceptRes.json()) as {
      data: AcceptInviteResultDto;
    }).data;
    expect(aliceAccept.groupId).toBe(groupId);
    expect(aliceAccept.memberId).toBe(vikramId);
    expect(aliceAccept.alreadyMember).toBe(false);
    expect(aliceAccept.claimedPlaceholder).toBe(true);

    // Group now has Alice under Vikram's memberId
    const detailAfterAlice = ((
      await (
        await apiReq(`/api/v1/groups/${groupId}`, "GET", { cookie: alice.cookie })
      ).json()
    ) as { data: GroupDetailDto }).data;
    const claimedAlice = detailAfterAlice.members.find((m) => m.id === vikramId)!;
    expect(claimedAlice.isPlaceholder).toBe(false);
    expect(claimedAlice.displayName).toBe("Alice");
    expect(claimedAlice.userId).toBe(alice.userId);

    // Alice re-accepting is idempotent & does NOT increment useCount
    const reAcceptRes = await apiReq(`/api/v1/invites/${openCreated.rawToken}/accept`, "POST", {
        cookie: alice.cookie,
      });
    expect(reAcceptRes.status).toBe(200);
    const reAccept = ((await reAcceptRes.json()) as {
      data: AcceptInviteResultDto;
    }).data;
    expect(reAccept.alreadyMember).toBe(true);

    const invitesAfterAlice = ((
      await (
        await apiReq(`/api/v1/groups/${groupId}/invites`, "GET", {
            cookie: owner.cookie,
          })
      ).json()
    ) as { data: GroupInviteDto[] }).data;
    expect(invitesAfterAlice[0]!.useCount).toBe(1);

    // Regular member Alice CANNOT create or revoke invites (403)
    expect(
      (
        await apiReq(`/api/v1/groups/${groupId}/invites`, "POST", {
            cookie: alice.cookie,
            body: { expiryDays: 1 },
          })
      ).status,
    ).toBe(403);

    // 6. Owner creates reserved single-use invite for Ananya
    const createReservedRes = await apiReq(`/api/v1/groups/${groupId}/invites`, "POST", {
        cookie: owner.cookie,
        body: { expiryDays: 3, claimMemberId: ananyaId },
      });
    expect(createReservedRes.status).toBe(201);
    const reserved = ((await createReservedRes.json()) as {
      data: CreatedInviteDto;
    }).data;
    expect(reserved.invite.maxUses).toBe(1);

    // Bob cannot override reservation to an invalid/different placeholder
    const mismatchClaimRes = await apiReq(`/api/v1/invites/${reserved.rawToken}/accept`, "POST", {
        cookie: bob.cookie,
        body: { claimMemberId: vikramId },
      });
    expect(mismatchClaimRes.status).toBe(409);

    // Bob accepts with empty body -> automatically claims Ananya & consumes maxUses=1
    const bobAcceptRes = await apiReq(`/api/v1/invites/${reserved.rawToken}/accept`, "POST", {
        cookie: bob.cookie,
      });
    expect(bobAcceptRes.status).toBe(200);
    const bobAccept = ((await bobAcceptRes.json()) as {
      data: AcceptInviteResultDto;
    }).data;
    expect(bobAccept.memberId).toBe(ananyaId);
    expect(bobAccept.claimedPlaceholder).toBe(true);

    // Carol cannot use the exhausted single-use link (409 INVITE_UNUSABLE)
    const carolUsedUpRes = await apiReq(`/api/v1/invites/${reserved.rawToken}/accept`, "POST", {
        cookie: carol.cookie,
      });
    expect(carolUsedUpRes.status).toBe(409);

    // 7. Revoke open invite -> Carol gets 409; expired invite -> Carol gets 409
    const revokeRes = await apiReq(
        `/api/v1/groups/${groupId}/invites/${openCreated.invite.id}`,
        "DELETE",
        { cookie: owner.cookie },);
    expect(revokeRes.status).toBe(200);

    const revokedPreview = ((
      await (
        await apiReq(`/api/v1/invites/${openCreated.rawToken}`, "GET")
      ).json()
    ) as { data: InvitePreviewDto }).data;
    expect(revokedPreview.isRevoked).toBe(true);
    expect(revokedPreview.isUsable).toBe(false);

    expect(
      (
        await apiReq(`/api/v1/invites/${openCreated.rawToken}/accept`, "POST", {
            cookie: carol.cookie,
          })
      ).status,
    ).toBe(409);

    // Create invite then force expiry in DB
    const expCreate = ((
      await (
        await apiReq(`/api/v1/groups/${groupId}/invites`, "POST", {
            cookie: owner.cookie,
            body: { expiryDays: 1 },
          })
      ).json()
    ) as { data: CreatedInviteDto }).data;

    await harness.db
      .collection("groupInvites")
      .updateOne(
        { _id: new ObjectId(expCreate.invite.id) },
        { $set: { expiresAt: new Date(Date.now() - 60_000) } },
      );

    expect(
      (
        await apiReq(`/api/v1/invites/${expCreate.rawToken}/accept`, "POST", {
            cookie: carol.cookie,
          })
      ).status,
    ).toBe(409);

    // 8. Archived group blocks creating invite (409 GROUP_ARCHIVED) but still allows revoking active invites
    const preArchiveInvite = ((
      await (
        await apiReq(`/api/v1/groups/${groupId}/invites`, "POST", {
            cookie: owner.cookie,
            body: { expiryDays: 7 },
          })
      ).json()
    ) as { data: CreatedInviteDto }).data;

    await apiReq(`/api/v1/groups/${groupId}/archive`, "POST", {
        cookie: owner.cookie,
        body: { archived: true },
      });

    expect(
      (
        await apiReq(`/api/v1/groups/${groupId}/invites`, "POST", {
            cookie: owner.cookie,
            body: { expiryDays: 7 },
          })
      ).status,
    ).toBe(409);

    expect(
      (
        await apiReq(
            `/api/v1/groups/${groupId}/invites/${preArchiveInvite.invite.id}`,
            "DELETE",
            { cookie: owner.cookie },)
      ).status,
    ).toBe(200);
  });

  it("reactivates former members preserving history, blocks claiming a placeholder on reactivation, and enforces the 50-member cap", async () => {
    const owner = await registerAndSignInUser({
      name: "Priya",
      email: "priya.m6@example.com",
    });
    const alice = await registerAndSignInUser({
      name: "Alice",
      email: "alice2.m6@example.com",
    });
    const latecomer = await registerAndSignInUser({
      name: "Latecomer",
      email: "late.m6@example.com",
    });

    const groupRes = await apiReq("/api/v1/groups", "POST", {
        cookie: owner.cookie,
        body: {
          name: "Alumni Reunion",
          type: "event",
          placeholderMemberNames: ["Guest"],
        },
      });
    const detail = ((await groupRes.json()) as { data: GroupDetailDto }).data;
    const groupId = detail.group.id;
    const guestId = detail.members.find((m) => m.displayName === "Guest")!.id;

    const inv = ((
      await (
        await apiReq(`/api/v1/groups/${groupId}/invites`, "POST", {
            cookie: owner.cookie,
            body: { expiryDays: 7 },
          })
      ).json()
    ) as { data: CreatedInviteDto }).data;

    // Alice joins as new member
    const join1 = ((
      await (
        await apiReq(`/api/v1/invites/${inv.rawToken}/accept`, "POST", {
            cookie: alice.cookie,
          })
      ).json()
    ) as { data: AcceptInviteResultDto }).data;
    const originalAliceMemberId = join1.memberId;

    // Alice leaves
    const leaveRes = await apiReq(`/api/v1/groups/${groupId}/leave`, "POST", {
        cookie: alice.cookie,
      });
    expect(leaveRes.status).toBe(200);

    // Alice cannot rejoin while trying to claim another placeholder
    const claimConflictRes = await apiReq(`/api/v1/invites/${inv.rawToken}/accept`, "POST", {
        cookie: alice.cookie,
        body: { claimMemberId: guestId },
      });
    expect(claimConflictRes.status).toBe(409);

    // Alice rejoins openly -> reactivates the SAME historical memberId
    const rejoinRes = await apiReq(`/api/v1/invites/${inv.rawToken}/accept`, "POST", {
        cookie: alice.cookie,
      });
    expect(rejoinRes.status).toBe(200);
    const rejoin = ((await rejoinRes.json()) as {
      data: AcceptInviteResultDto;
    }).data;
    expect(rejoin.memberId).toBe(originalAliceMemberId);
    expect(rejoin.claimedPlaceholder).toBe(false);

    // Check notifications & activities recorded
    const notifs = await harness.db
      .collection("notifications")
      .find({
        userId: new ObjectId(owner.userId),
        type: "member_joined",
      })
      .toArray();
    expect(notifs.length).toBeGreaterThanOrEqual(2);

    // Fill group to 50 active members and verify 51st non-claiming join returns 409
    const currentCount = await harness.db
      .collection("groupMembers")
      .countDocuments({ groupId: new ObjectId(groupId), status: "active" });
    const fillers = Array.from({ length: 50 - currentCount }, (_, i) => ({
      _id: new ObjectId(),
      groupId: new ObjectId(groupId),
      userId: null,
      placeholderName: `Filler ${i + 1}`,
      displayNameSnapshot: `Filler ${i + 1}`,
      role: "member",
      status: "active",
      joinedAt: new Date(Date.now() + 100 + i),
      leftAt: null,
    }));
    await harness.db.collection("groupMembers").insertMany(fillers);

    const overCapRes = await apiReq(`/api/v1/invites/${inv.rawToken}/accept`, "POST", {
        cookie: latecomer.cookie,
      });
    expect(overCapRes.status).toBe(409);
  });
});
