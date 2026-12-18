import { verifyPassword } from "better-auth/crypto";
import { AppError } from "@/server/api/errors";
import { AuthenticatedActor } from "@/server/auth/require-user";
import { withFinancialTransaction } from "@/server/db/client";
import { guestUserRepository } from "@/server/repositories/guest-user.repository";
import { userContactRepository } from "@/server/repositories/user-contact.repository";
import { userRepository } from "@/server/repositories/user.repository";
import {
  DeleteAccountInput,
  toUserDto,
  UpdateProfileInput,
  UserDto,
  UserPhoneSearchResultDto,
} from "@/validation/auth";

export interface SessionSummaryDto {
  id: string;
  ipAddress: string | null;
  userAgent: string | null;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  isCurrent: boolean;
}

export const userService = {
  async getMe(actor: AuthenticatedActor): Promise<UserDto> {
    return toUserDto(actor.user);
  },

  async updateMe(
    actor: AuthenticatedActor,
    input: UpdateProfileInput,
  ): Promise<UserDto> {
    const updated = await withFinancialTransaction(async (session) => {
      return userRepository.updateProfile(
        actor.userId,
        {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.phone !== undefined ? { phone: input.phone } : {}),
          ...(input.theme !== undefined ? { theme: input.theme } : {}),
          ...(input.timezone !== undefined
            ? { timezone: input.timezone }
            : {}),
        },
        session,
      );
    });

    if (!updated) {
      throw AppError.notFound("User account not found.");
    }
    return toUserDto(updated);
  },

  async searchByPhone(
    actor: AuthenticatedActor,
    normalizedPhone: string,
  ): Promise<UserPhoneSearchResultDto> {
    const [match, guest, contacts] = await Promise.all([
      userRepository.findActiveByPhone(normalizedPhone),
      guestUserRepository.findByPhone(normalizedPhone),
      userContactRepository.findLookupForOwner(actor.userId),
    ]);
    const savedContactName = contacts.resolveByPhone(normalizedPhone);
    if (match) {
      return {
        found: true,
        isSelf: match._id.equals(actor.userId),
        user: {
          id: match._id.toHexString(),
          name: match.name,
        },
        guest: null,
        savedContactName:
          contacts.resolveByUserId(match._id) ?? savedContactName,
      };
    }
    return {
      found: false,
      isSelf: false,
      user: null,
      guest: guest
        ? {
            id: guest._id.toHexString(),
            defaultName: guest.defaultName,
          }
        : null,
      savedContactName,
    };
  },

  async listMySessions(
    actor: AuthenticatedActor,
  ): Promise<SessionSummaryDto[]> {
    const docs = await userRepository.listActiveSessions(actor.userId);
    return docs.map((s) => ({
      id: s._id.toHexString(),
      ipAddress: s.ipAddress ?? null,
      userAgent: s.userAgent ?? null,
      createdAt: s.createdAt.toISOString(),
      updatedAt: s.updatedAt.toISOString(),
      expiresAt: s.expiresAt.toISOString(),
      isCurrent: s._id.equals(actor.sessionId),
    }));
  },

  async revokeOtherMySessions(
    actor: AuthenticatedActor,
  ): Promise<{ revokedCount: number }> {
    const revokedCount = await userRepository.revokeOtherSessions(
      actor.userId,
      actor.sessionId,
    );
    return { revokedCount };
  },

  async deleteMyAccount(
    actor: AuthenticatedActor,
    input: DeleteAccountInput,
  ): Promise<{ deleted: true }> {
    const hash = await userRepository.findCredentialPasswordHash(actor.userId);
    if (!hash) {
      throw AppError.badRequest(
        "Password credential not found for this account.",
      );
    }
    const valid = await verifyPassword({
      hash,
      password: input.password,
    });
    if (!valid) {
      throw AppError.validation("Incorrect password.", { field: "password" });
    }

    await withFinancialTransaction(async (session) => {
      await userRepository.anonymiseAndErasePersonalData(actor.userId, session);
    });

    return { deleted: true };
  },
};
