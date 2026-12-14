import { z } from "zod";
import { ComputedMemberBalance } from "@/domain/balance";
import {
  CategorySpendSliceDto,
  DailySpendPointDto,
  MonthlySummaryPointDto,
} from "@/domain/report";
import { isValidCalendarDate, isValidYearMonth } from "@/lib/dates";
import { GroupActivityDto, GroupListItemDto } from "./group";
import { PersonalTransactionDto } from "./personal";

export const dashboardQuerySchema = z
  .object({
    month: z
      .string()
      .trim()
      .refine(isValidYearMonth, "Invalid YYYY-MM month.")
      .optional(),
  })
  .strict();

export const reportPeriodQuerySchema = z
  .object({
    month: z
      .string()
      .trim()
      .refine(isValidYearMonth, "Invalid YYYY-MM month.")
      .optional(),
    startDate: z
      .string()
      .trim()
      .refine(isValidCalendarDate, "Invalid YYYY-MM-DD calendar date.")
      .optional(),
    endDate: z
      .string()
      .trim()
      .refine(isValidCalendarDate, "Invalid YYYY-MM-DD calendar date.")
      .optional(),
  })
  .strict()
  .refine((d) => !(d.month && (d.startDate || d.endDate)), {
    message: "Cannot combine 'month' with 'startDate' or 'endDate'.",
  })
  .refine((d) => !(d.startDate && d.endDate && d.startDate > d.endDate), {
    message: "'startDate' cannot be after 'endDate'.",
  });

export type DashboardQuery = z.infer<typeof dashboardQuerySchema>;
export type ReportPeriodQuery = z.infer<typeof reportPeriodQuerySchema>;

export interface DashboardReportDto {
  month: string;
  monthSummary: MonthlySummaryPointDto;
  youAreOwedGroupsPaise: number;
  youOweGroupsPaise: number;
  categorySlices: CategorySpendSliceDto[];
  sixMonthTrend: MonthlySummaryPointDto[];
  recentTransactions: PersonalTransactionDto[];
  recentGroupActivities: GroupActivityDto[];
  topGroups: GroupListItemDto[];
  isCompletelyEmpty: boolean;
}

export interface PersonalReportDto {
  period: {
    month: string | null;
    startDate: string;
    endDate: string;
  };
  count: number;
  totalIncomePaise: number;
  totalExpensePaise: number;
  netPaise: number;
  categorySlices: CategorySpendSliceDto[];
  monthlyTrend: MonthlySummaryPointDto[];
  dailySeries: DailySpendPointDto[];
}

export interface GroupReportDto {
  groupId: string;
  period: {
    month: string | null;
    startDate: string | null;
    endDate: string | null;
  };
  expenseCount: number;
  totalSpentPaise: number;
  categorySlices: CategorySpendSliceDto[];
  dailySeries: DailySpendPointDto[];
  balances: {
    groupTotalPaise: number;
    outstandingPaise: number;
    members: ComputedMemberBalance[];
  };
}
