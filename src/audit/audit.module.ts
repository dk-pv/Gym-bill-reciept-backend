import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Global,
  HttpCode,
  Injectable,
  Logger,
  Module,
  NotFoundException,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import {
  type AuthenticatedAdmin,
  type AuthenticatedRequest,
  Roles,
} from '../auth/auth.guard.js';
import { describeError } from '../common/http.js';
import { databaseProblem, PrismaService } from '../database/prisma.service.js';
import type { Prisma } from '../generated/prisma/client.js';
import type { AdminRole } from '../generated/prisma/enums.js';

export type AuditAction =
  | 'LOGIN'
  | 'LOGOUT'
  | 'LOGIN_LOCKED_OUT'
  | 'RECEIPT_CREATED'
  | 'RECEIPT_REISSUED'
  | 'RECEIPT_VOIDED'
  | 'RECEIPT_DELETED'
  | 'RECEIPT_DOWNLOADED'
  | 'RECEIPT_PRINTED'
  | 'MEMBER_CREATED'
  | 'MEMBER_UPDATED'
  | 'MEMBER_RENEWED'
  | 'MEMBER_ARCHIVED'
  | 'MEMBER_RESTORED'
  | 'PLAN_CREATED'
  | 'PLAN_UPDATED'
  | 'PLAN_ARCHIVED'
  | 'PLAN_RESTORED'
  | 'CATALOGUE_CREATED'
  | 'CATALOGUE_UPDATED'
  | 'SETTINGS_UPDATED'
  | 'PAPER_SETTINGS_UPDATED'
  | 'MEMBER_ID_SETTINGS_UPDATED'
  | 'PT_SETTINGS_UPDATED'
  | 'LOGO_UPDATED'
  | 'LOGO_REMOVED'
  | 'ASSET_UPLOADED'
  | 'ASSET_REMOVED'
  | 'STAFF_CREATED'
  | 'STAFF_UPDATED'
  | 'STAFF_PT_UPDATED'
  | 'STAFF_ACTIVATED'
  | 'STAFF_DEACTIVATED'
  | 'STAFF_PASSWORD_RESET'
  | 'ADMIN_CREATED'
  | 'ADMIN_UPDATED'
  | 'ADMIN_ACTIVATED'
  | 'ADMIN_DEACTIVATED'
  | 'ADMIN_PASSWORD_RESET';

export interface RecordAuditInput {
  actor?: Pick<AuthenticatedAdmin, 'id' | 'email' | 'fullName' | 'role'> | null;
  actorId?: string | null;
  actorName?: string | null;
  actorRole?: AdminRole | null;
  action: AuditAction;
  targetType?: string;
  targetId?: string;
  summary: string;
  metadata?: Prisma.InputJsonValue;
}

class ListAuditQuery {
  @IsOptional() @IsUUID() actorId?: string;
  @IsOptional() @IsString() @MaxLength(60) action?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page = 1;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) pageSize = 30;
}

class ReceiptActionAuditDto {
  @IsUUID() receiptId: string;
  @IsIn(['RECEIPT_DOWNLOADED', 'RECEIPT_PRINTED'])
  action: 'RECEIPT_DOWNLOADED' | 'RECEIPT_PRINTED';
}

@Injectable()
export class AuditService {
  private readonly log = new Logger('Audit');

  constructor(private readonly prisma: PrismaService) {}

  async record(
    input: RecordAuditInput,
    tx?: Prisma.TransactionClient,
  ): Promise<void> {
    const data: Prisma.AuditLogUncheckedCreateInput = {
      actorId: input.actor?.id ?? input.actorId ?? null,
      actorName:
        input.actor?.fullName?.trim() ||
        input.actor?.email ||
        input.actorName ||
        null,
      actorRole: input.actor?.role ?? input.actorRole ?? null,
      action: input.action,
      targetType: input.targetType ?? null,
      targetId: input.targetId ?? null,
      summary: input.summary.slice(0, 300),
      metadata: input.metadata ?? undefined,
    };
    if (tx) {
      await tx.auditLog.create({ data });
      return;
    }
    try {
      await this.prisma.auditLog.create({ data });
    } catch (e) {
      const problem = databaseProblem(e);
      this.log.warn(
        `Failed to record audit event ${input.action}: ${problem?.log ?? describeError(e)}`,
      );
    }
  }

  async list(query: ListAuditQuery) {
    const where: Prisma.AuditLogWhereInput = {
      ...(query.actorId ? { actorId: query.actorId } : {}),
      ...(query.action?.trim() ? { action: query.action.trim() } : {}),
    };
    const skip = (query.page - 1) * query.pageSize;
    const { total, data } = await this.prisma.withRetry(async () => {
      const total = await this.prisma.auditLog.count({ where });
      const data =
        skip >= total
          ? []
          : await this.prisma.auditLog.findMany({
              where,
              orderBy: { createdAt: 'desc' },
              skip,
              take: query.pageSize,
              select: {
                id: true,
                actorId: true,
                actorName: true,
                actorRole: true,
                action: true,
                targetType: true,
                targetId: true,
                summary: true,
                createdAt: true,
              },
            });
      return { total, data };
    });
    return {
      data,
      total,
      page: query.page,
      pageSize: query.pageSize,
      totalPages: Math.max(1, Math.ceil(total / query.pageSize)),
    };
  }
}

@ApiTags('audit')
@Controller('admin/audit')
@Roles('ADMIN')
export class AdminAuditController {
  constructor(private readonly audit: AuditService) {}

  @Get()
  list(@Query() query: ListAuditQuery) {
    return this.audit.list(query);
  }
}

@ApiTags('audit')
@Controller('audit')
@Roles('ADMIN', 'STAFF')
export class AuditController {
  constructor(
    private readonly audit: AuditService,
    private readonly prisma: PrismaService,
  ) {}

  @Post('receipt-action')
  @HttpCode(200)
  async logReceiptAction(
    @Body() dto: ReceiptActionAuditDto,
    @Req() req: AuthenticatedRequest,
  ) {
    const user = req.admin!;
    const receipt = await this.prisma.withRetry(() =>
      this.prisma.receipt.findUnique({
        where: { id: dto.receiptId },
        select: { id: true, receiptNumber: true, createdByAdminId: true },
      }),
    );
    if (!receipt) throw new NotFoundException('Receipt not found');
    if (user.role === 'STAFF' && receipt.createdByAdminId !== user.id) {
      throw new ForbiddenException('You can only access receipts you created.');
    }
    await this.audit.record({
      actor: user,
      action: dto.action,
      targetType: 'receipt',
      targetId: receipt.id,
      summary:
        dto.action === 'RECEIPT_PRINTED'
          ? `Printed receipt ${receipt.receiptNumber}`
          : `Downloaded PDF for ${receipt.receiptNumber}`,
    });
    return { ok: true };
  }
}

@Global()
@Module({
  controllers: [AdminAuditController, AuditController],
  providers: [AuditService],
  exports: [AuditService],
})
export class AuditModule {}
