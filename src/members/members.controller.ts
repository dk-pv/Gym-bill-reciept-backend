import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  HttpCode,
  Injectable,
  Module,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { ApiTags, PartialType } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsEmail,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { AuditService } from '../audit/audit.module.js';
import {
  type AuthenticatedAdmin,
  type AuthenticatedRequest,
  Roles,
} from '../auth/auth.guard.js';
import { isPrismaError, PrismaService } from '../database/prisma.service.js';
import type { Prisma } from '../generated/prisma/client.js';
import {
  MemberGender,
  MemberIdYearMode,
  MemberStatus,
} from '../generated/prisma/enums.js';
import { istDate, istDayStart } from '../receipts/numbering.js';
import {
  IsInternationalPhone,
  normalizeInternationalPhone,
  phoneLookupVariants,
} from '../common/phone.js';
import { ReceiptText } from '../receipts/receipt-fonts.js';
import {
  allocateMemberId,
  computeExpiryDate,
  reserveManualMemberCode,
} from './member-id.js';

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const MEMBER_CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9/_-]{1,39}$/;

function parseDateColumn(value: string, label: string): Date {
  if (!DATE_PATTERN.test(value)) {
    throw new BadRequestException(`${label} must be YYYY-MM-DD`);
  }
  const d = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== value) {
    throw new BadRequestException(`${label} is not a valid date`);
  }
  return d;
}

const emptyToNull = () =>
  Transform(({ value }) =>
    typeof value === 'string' ? value.trim() || null : value,
  );

class CreateMemberDto {
  @IsOptional()
  @IsString()
  @emptyToNull()
  @Matches(MEMBER_CODE_PATTERN, {
    message: 'Member ID must be 2-40 characters using letters, numbers, -, / or _',
  })
  memberCode?: string;

  @IsString() @Length(1, 120) @ReceiptText() name: string;

  @IsOptional()
  @emptyToNull()
  @IsInternationalPhone('Please enter a valid mobile number.')
  mobile?: string | null;

  @IsOptional()
  @emptyToNull()
  @IsEmail({}, { message: 'Please enter a valid email address.' })
  @MaxLength(160)
  email?: string | null;

  @IsOptional() @emptyToNull() @IsEnum(MemberGender) gender?: MemberGender | null;

  @IsOptional() @emptyToNull() @Matches(DATE_PATTERN) dateOfBirth?: string | null;

  @IsOptional() @emptyToNull() @IsString() @MaxLength(400) address?: string | null;

  @IsOptional() @emptyToNull() @IsUUID() membershipPlanId?: string | null;

  @IsOptional() @emptyToNull() @Matches(DATE_PATTERN) membershipStartDate?: string | null;

  @IsOptional() @emptyToNull() @Matches(DATE_PATTERN) membershipExpiryDate?: string | null;

  @IsOptional() @IsEnum(MemberStatus) status?: MemberStatus;

  @IsOptional() @emptyToNull() @IsString() @MaxLength(500) notes?: string | null;
}

class UpdateMemberDto extends PartialType(CreateMemberDto) {}

class RenewMemberDto {
  @IsOptional() @IsUUID() membershipPlanId?: string;
  @IsOptional() @Matches(DATE_PATTERN) membershipStartDate?: string;
  @IsOptional() @Matches(DATE_PATTERN) membershipExpiryDate?: string;
  @IsOptional() @IsString() @MaxLength(300) notes?: string;
}

class ListMembersQuery {
  @IsOptional() @IsString() @MaxLength(80) q?: string;
  @IsOptional() @IsUUID() membershipPlanId?: string;
  @IsOptional() @IsEnum(MemberStatus) status?: MemberStatus;
  @IsOptional() @Matches(DATE_PATTERN) registeredFrom?: string;
  @IsOptional() @Matches(DATE_PATTERN) registeredTo?: string;
  @IsOptional() @Matches(DATE_PATTERN) expiryFrom?: string;
  @IsOptional() @Matches(DATE_PATTERN) expiryTo?: string;
  @IsOptional()
  @Transform(({ value }) =>
    value === 'true' || value === true
      ? true
      : value === 'false' || value === false
        ? false
        : value,
  )
  @IsBoolean()
  expiringSoon?: boolean;
  @IsOptional()
  @Transform(({ value }) =>
    value === 'true' || value === true
      ? true
      : value === 'false' || value === false
        ? false
        : value,
  )
  @IsBoolean()
  includeArchived?: boolean;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page = 1;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(50) pageSize = 20;
}

class SearchMembersQuery {
  @IsOptional() @IsString() @MaxLength(80) q?: string;
}

class BillingCreateMemberDto {
  @IsString()
  @Length(1, 120)
  @Matches(/\S/, { message: 'Member name is required.' })
  @ReceiptText()
  name: string;

  @IsOptional()
  @emptyToNull()
  @IsInternationalPhone('Please enter a valid mobile number.')
  mobile?: string | null;

  @IsOptional() @emptyToNull() @IsEnum(MemberGender) gender?: MemberGender | null;
}

const BILLING_MEMBER_SELECT = {
  id: true,
  memberCode: true,
  name: true,
  mobile: true,
  membershipPlanId: true,
  membershipPlanName: true,
  membershipStartDate: true,
  membershipExpiryDate: true,
  status: true,
} satisfies Prisma.MemberSelect;

@Injectable()
export class MembersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async list(query: ListMembersQuery) {
    const q = query.q?.trim();
    const todayDate = query.expiringSoon
      ? new Date(`${istDate(new Date())}T00:00:00.000Z`)
      : null;
    const soonDate = todayDate
      ? new Date(todayDate.getTime() + 7 * 86_400_000)
      : null;

    const where: Prisma.MemberWhereInput = {
      ...(query.expiringSoon
        ? {
            status: 'ACTIVE',
            membershipExpiryDate: { gte: todayDate!, lte: soonDate! },
          }
        : query.status
          ? { status: query.status }
          : query.includeArchived
            ? {}
            : { status: { not: 'ARCHIVED' } }),
      ...(query.membershipPlanId
        ? { membershipPlanId: query.membershipPlanId }
        : {}),
      ...(query.registeredFrom || query.registeredTo
        ? {
            createdAt: {
              gte: query.registeredFrom
                ? istDayStart(query.registeredFrom)
                : undefined,
              lt: query.registeredTo
                ? new Date(
                    istDayStart(query.registeredTo).getTime() + 86_400_000,
                  )
                : undefined,
            },
          }
        : {}),
      ...(!query.expiringSoon && (query.expiryFrom || query.expiryTo)
        ? {
            membershipExpiryDate: {
              gte: query.expiryFrom
                ? parseDateColumn(query.expiryFrom, 'expiryFrom')
                : undefined,
              lte: query.expiryTo
                ? parseDateColumn(query.expiryTo, 'expiryTo')
                : undefined,
            },
          }
        : {}),
      ...(q && {
        OR: [
          { memberCode: { contains: q, mode: 'insensitive' } },
          { name: { contains: q, mode: 'insensitive' } },
          { mobile: { contains: q } },
          ...(q.replace(/[\s()-]/g, '') !== q &&
          /\d{3}/.test(q.replace(/\D/g, ''))
            ? [{ mobile: { contains: q.replace(/\D/g, '').replace(/^91(?=[6-9]\d{9}$)/, '') } }]
            : []),
        ],
      }),
    };

    const skip = (query.page - 1) * query.pageSize;
    const orderBy: Prisma.MemberOrderByWithRelationInput[] = query.expiringSoon
      ? [{ membershipExpiryDate: 'asc' }, { name: 'asc' }]
      : [{ createdAt: 'desc' }, { name: 'asc' }];
    const { total, data } = await this.prisma.withRetry(async () => {
      const total = await this.prisma.member.count({ where });
      const data =
        skip >= total
          ? []
          : await this.prisma.member.findMany({
              where,
              orderBy,
              skip,
              take: query.pageSize,
              include: {
                membershipPlan: true,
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

  search(q?: string) {
    const term = q?.trim();
    return this.prisma.withRetry(() =>
      this.prisma.member.findMany({
        where: {
          status: { not: 'ARCHIVED' },
          ...(term
            ? {
                OR: [
                  { memberCode: { contains: term, mode: 'insensitive' } },
                  { name: { contains: term, mode: 'insensitive' } },
                  { mobile: { contains: term } },
                  ...(term.replace(/[\s()-]/g, '') !== term &&
                  /\d{3}/.test(term.replace(/\D/g, ''))
                    ? [
                        {
                          mobile: {
                            contains: term
                              .replace(/\D/g, '')
                              .replace(/^91(?=[6-9]\d{9}$)/, ''),
                          },
                        },
                      ]
                    : []),
                ],
              }
            : {}),
        },
        orderBy: [{ updatedAt: 'desc' }, { name: 'asc' }],
        take: 15,
        include: {
          membershipPlan: true,
        },
      }),
    );
  }

  async get(id: string) {
    const member = await this.prisma.withRetry(() =>
      this.prisma.member.findUnique({
        where: { id },
        include: {
          membershipPlan: true,
          history: {
            orderBy: { createdAt: 'desc' },
            take: 50,
            include: {
              receipt: {
                select: {
                  id: true,
                  receiptNumber: true,
                  issuedAt: true,
                  total: true,
                  status: true,
                },
              },
            },
          },
        },
      }),
    );
    if (!member) throw new NotFoundException('Member not found');

    const receipts = await this.prisma.withRetry(() =>
      this.prisma.receipt.findMany({
        where: {
          OR: [
            { memberId: member.id },
            { AND: [{ memberId: null }, { memberCode: member.memberCode }] },
          ],
        },
        orderBy: { issuedAt: 'desc' },
        take: 50,
        select: {
          id: true,
          receiptNumber: true,
          status: true,
          issuedAt: true,
          memberName: true,
          memberCode: true,
          memberPhone: true,
          membershipType: true,
          subtotal: true,
          discount: true,
          total: true,
          paymentMethod: true,
          createdByUsername: true,
        },
      }),
    );

    return {
      ...member,
      receipts,
    };
  }

  async create(dto: CreateMemberDto) {
    const dob = dto.dateOfBirth
      ? parseDateColumn(dto.dateOfBirth, 'dateOfBirth')
      : null;
    if (dob && dob.toISOString().slice(0, 10) > istDate(new Date())) {
      throw new BadRequestException('Date of birth cannot be in the future');
    }
    const status = dto.status ?? MemberStatus.ACTIVE;
    if (status === MemberStatus.ARCHIVED) {
      throw new BadRequestException('New members cannot start as ARCHIVED');
    }

    try {
      return await this.prisma.$transaction(
        async (tx) => {
          const settings = await tx.gymSettings.findUnique({
            where: { id: 1 },
          });
          const fmt = {
            prefix: settings?.memberIdPrefix ?? 'BNB',
            separator: settings?.memberIdSeparator ?? '-',
            digits: settings?.memberIdDigits ?? 4,
            startNumber: settings?.memberIdStartNumber ?? 1,
            yearMode: settings?.memberIdYearMode ?? MemberIdYearMode.NONE,
          };

          let memberCode: string;
          if (dto.memberCode?.trim()) {
            memberCode = dto.memberCode.trim().toUpperCase();
            const available = await reserveManualMemberCode(tx, memberCode);
            if (!available) {
              throw new ConflictException('This Member ID already exists.');
            }
          } else {
            memberCode = await allocateMemberId(tx, fmt);
          }

          let plan = null;
          if (dto.membershipPlanId) {
            plan = await tx.membershipPlan.findUnique({
              where: { id: dto.membershipPlanId },
            });
            if (!plan || plan.archivedAt) {
              throw new BadRequestException(
                'Selected membership plan is not available',
              );
            }
          }

          const todayUtc = parseDateColumn(istDate(new Date()), 'today');
          const startDate = dto.membershipStartDate
            ? parseDateColumn(dto.membershipStartDate, 'membershipStartDate')
            : plan
              ? todayUtc
              : null;
          const expiryDate = dto.membershipExpiryDate
            ? parseDateColumn(dto.membershipExpiryDate, 'membershipExpiryDate')
            : plan && startDate
              ? computeExpiryDate(startDate, plan.durationValue, plan.durationUnit)
              : null;

          if (startDate && expiryDate && expiryDate < startDate) {
            throw new BadRequestException(
              'Membership expiry date cannot be before start date',
            );
          }

          const member = await tx.member.create({
            data: {
              memberCode,
              name: dto.name.trim(),
              mobile: dto.mobile ? normalizeInternationalPhone(dto.mobile) : null,
              email: dto.email?.trim().toLowerCase() || null,
              gender: dto.gender ?? null,
              dateOfBirth: dob,
              address: dto.address?.trim() || null,
              membershipPlanId: plan?.id ?? null,
              membershipPlanName: plan?.name ?? null,
              membershipStartDate: startDate,
              membershipExpiryDate: expiryDate,
              status,
              notes: dto.notes?.trim() || null,
            },
            include: { membershipPlan: true },
          });

          if (plan) {
            await tx.membershipHistory.create({
              data: {
                memberId: member.id,
                membershipPlanId: plan.id,
                planName: plan.name,
                planCode: plan.planCode,
                priceCharged:
                  plan.pricingType === 'FIXED' ? plan.price : null,
                eventType: 'ENROLLED',
                startDate,
                expiryDate,
                notes: 'Initial registration',
              },
            });
          }

          return member;
        },
        { maxWait: 10_000, timeout: 15_000 },
      );
    } catch (e) {
      if (isPrismaError(e, 'P2002')) {
        throw new ConflictException('This Member ID already exists.');
      }
      throw e;
    }
  }

  async update(id: string, dto: UpdateMemberDto) {
    const existing = await this.prisma.member.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Member not found');

    const cleared = (['name', 'memberCode', 'status'] as const).filter(
      (k) => dto[k] === null,
    );
    if (cleared.length) {
      throw new BadRequestException(`${cleared.join(', ')} cannot be null`);
    }

    const dob =
      dto.dateOfBirth !== undefined
        ? dto.dateOfBirth
          ? parseDateColumn(dto.dateOfBirth, 'dateOfBirth')
          : null
        : existing.dateOfBirth;
    if (dob && dob.toISOString().slice(0, 10) > istDate(new Date())) {
      throw new BadRequestException('Date of birth cannot be in the future');
    }

    try {
      return await this.prisma.$transaction(
        async (tx) => {
          let memberCode = existing.memberCode;
          if (dto.memberCode !== undefined) {
            const nextCode = dto.memberCode.trim().toUpperCase();
            if (nextCode !== existing.memberCode.toUpperCase()) {
              const available = await reserveManualMemberCode(tx, nextCode);
              if (!available) {
                throw new ConflictException('This Member ID already exists.');
              }
            }
            memberCode = nextCode;
          }

          let planId = existing.membershipPlanId;
          let planName = existing.membershipPlanName;
          let loadedPlan = null;
          if (dto.membershipPlanId !== undefined) {
            if (!dto.membershipPlanId) {
              planId = null;
              planName = null;
            } else {
              loadedPlan = await tx.membershipPlan.findUnique({
                where: { id: dto.membershipPlanId },
              });
              if (!loadedPlan || loadedPlan.archivedAt) {
                throw new BadRequestException(
                  'Selected membership plan is not available',
                );
              }
              planId = loadedPlan.id;
              planName = loadedPlan.name;
            }
          }

          const startDate =
            dto.membershipStartDate !== undefined
              ? dto.membershipStartDate
                ? parseDateColumn(dto.membershipStartDate, 'membershipStartDate')
                : null
              : existing.membershipStartDate;
          let expiryDate =
            dto.membershipExpiryDate !== undefined
              ? dto.membershipExpiryDate
                ? parseDateColumn(dto.membershipExpiryDate, 'membershipExpiryDate')
                : null
              : existing.membershipExpiryDate;
          if (
            loadedPlan &&
            dto.membershipExpiryDate === undefined &&
            startDate
          ) {
            expiryDate = computeExpiryDate(
              startDate,
              loadedPlan.durationValue,
              loadedPlan.durationUnit,
            );
          }

          if (startDate && expiryDate && expiryDate < startDate) {
            throw new BadRequestException(
              'Membership expiry date cannot be before start date',
            );
          }

          const nextStatus = dto.status ?? existing.status;
          const archivedAt =
            nextStatus === MemberStatus.ARCHIVED
              ? (existing.archivedAt ?? new Date())
              : dto.status !== undefined
                ? null
                : existing.archivedAt;

          const updated = await tx.member.update({
            where: { id },
            data: {
              memberCode,
              name: dto.name !== undefined ? dto.name.trim() : existing.name,
              mobile:
                dto.mobile !== undefined
                  ? dto.mobile
                    ? normalizeInternationalPhone(dto.mobile)
                    : null
                  : existing.mobile,
              email:
                dto.email !== undefined
                  ? dto.email?.trim().toLowerCase() || null
                  : existing.email,
              gender: dto.gender !== undefined ? dto.gender : existing.gender,
              dateOfBirth: dob,
              address:
                dto.address !== undefined
                  ? dto.address?.trim() || null
                  : existing.address,
              membershipPlanId: planId,
              membershipPlanName: planName,
              membershipStartDate: startDate,
              membershipExpiryDate: expiryDate,
              status: nextStatus,
              archivedAt,
              notes:
                dto.notes !== undefined
                  ? dto.notes?.trim() || null
                  : existing.notes,
            },
            include: { membershipPlan: true },
          });

          if (
            loadedPlan &&
            loadedPlan.id !== existing.membershipPlanId
          ) {
            await tx.membershipHistory.create({
              data: {
                memberId: updated.id,
                membershipPlanId: loadedPlan.id,
                planName: loadedPlan.name,
                planCode: loadedPlan.planCode,
                priceCharged:
                  loadedPlan.pricingType === 'FIXED' ? loadedPlan.price : null,
                eventType: 'UPDATED',
                startDate,
                expiryDate,
                notes: 'Plan updated from member profile',
              },
            });
          }

          return updated;
        },
        { maxWait: 10_000, timeout: 15_000 },
      );
    } catch (e) {
      if (isPrismaError(e, 'P2002')) {
        throw new ConflictException('This Member ID already exists.');
      }
      throw e;
    }
  }

  async renew(id: string, dto: RenewMemberDto) {
    const existing = await this.prisma.member.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Member not found');

    return this.prisma.$transaction(
      async (tx) => {
        const planId = dto.membershipPlanId ?? existing.membershipPlanId;
        if (!planId) {
          throw new BadRequestException(
            'Select a membership plan to renew membership',
          );
        }
        const plan = await tx.membershipPlan.findUnique({
          where: { id: planId },
        });
        if (!plan || plan.archivedAt) {
          throw new BadRequestException(
            'Selected membership plan is not available',
          );
        }

        const todayUtc = parseDateColumn(istDate(new Date()), 'today');
        const defaultStart =
          existing.membershipExpiryDate && existing.membershipExpiryDate > todayUtc
            ? existing.membershipExpiryDate
            : todayUtc;
        const startDate = dto.membershipStartDate
          ? parseDateColumn(dto.membershipStartDate, 'membershipStartDate')
          : defaultStart;
        const expiryDate = dto.membershipExpiryDate
          ? parseDateColumn(dto.membershipExpiryDate, 'membershipExpiryDate')
          : computeExpiryDate(startDate, plan.durationValue, plan.durationUnit);

        if (expiryDate < startDate) {
          throw new BadRequestException(
            'Membership expiry date cannot be before start date',
          );
        }

        const updated = await tx.member.update({
          where: { id },
          data: {
            membershipPlanId: plan.id,
            membershipPlanName: plan.name,
            membershipStartDate: startDate,
            membershipExpiryDate: expiryDate,
            status: MemberStatus.ACTIVE,
            archivedAt: null,
          },
          include: { membershipPlan: true },
        });

        await tx.membershipHistory.create({
          data: {
            memberId: updated.id,
            membershipPlanId: plan.id,
            planName: plan.name,
            planCode: plan.planCode,
            priceCharged: plan.pricingType === 'FIXED' ? plan.price : null,
            eventType: 'RENEWED',
            startDate,
            expiryDate,
            notes: dto.notes?.trim() || 'Membership renewed',
          },
        });

        return updated;
      },
      { maxWait: 10_000, timeout: 15_000 },
    );
  }

  async archive(id: string) {
    const existing = await this.prisma.member.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Member not found');
    return this.prisma.member.update({
      where: { id },
      data: {
        status: MemberStatus.ARCHIVED,
        archivedAt: existing.archivedAt ?? new Date(),
      },
      include: { membershipPlan: true },
    });
  }

  async restore(id: string) {
    const existing = await this.prisma.member.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Member not found');
    const today = istDate(new Date());
    const expired =
      existing.membershipExpiryDate &&
      existing.membershipExpiryDate.toISOString().slice(0, 10) < today;
    return this.prisma.member.update({
      where: { id },
      data: {
        status: expired ? MemberStatus.EXPIRED : MemberStatus.ACTIVE,
        archivedAt: null,
      },
      include: { membershipPlan: true },
    });
  }

  /** Minimal member lookup for front-desk billing (requires >= 2 search chars to prevent full dumps). */
  searchForBilling(q?: string) {
    const term = q?.trim() ?? '';
    if (term.length < 2) return Promise.resolve([]);
    return this.prisma.withRetry(() =>
      this.prisma.member.findMany({
        where: {
          status: { not: 'ARCHIVED' },
          OR: [
            { memberCode: { contains: term, mode: 'insensitive' } },
            { name: { contains: term, mode: 'insensitive' } },
            { mobile: { contains: term } },
            ...(term.replace(/[\s()-]/g, '') !== term &&
            /\d{3}/.test(term.replace(/\D/g, ''))
              ? [
                  {
                    mobile: {
                      contains: term
                        .replace(/\D/g, '')
                        .replace(/^91(?=[6-9]\d{9}$)/, ''),
                    },
                  },
                ]
              : []),
          ],
        },
        orderBy: [{ updatedAt: 'desc' }, { name: 'asc' }],
        take: 15,
        select: BILLING_MEMBER_SELECT,
      }),
    );
  }

  /** Creates a new member directly from Receipt Maker using configured atomic Member ID generation. */
  async createForBilling(
    dto: BillingCreateMemberDto,
    actor?: AuthenticatedAdmin,
  ) {
    const name = dto.name.trim();
    const mobile = dto.mobile ? normalizeInternationalPhone(dto.mobile) : null;
    try {
      return await this.prisma.$transaction(
        async (tx) => {
          if (mobile) {
            const dup = await tx.member.findFirst({
              where: {
                status: { not: 'ARCHIVED' },
                mobile: { in: phoneLookupVariants(mobile) },
                name: { equals: name, mode: 'insensitive' },
              },
              select: { id: true, memberCode: true },
            });
            if (dup) {
              throw new ConflictException(
                'Member already exists. Select them from the list.',
              );
            }
          }

          const settings = await tx.gymSettings.findUnique({ where: { id: 1 } });
          const fmt = {
            prefix: settings?.memberIdPrefix ?? 'BNB',
            separator: settings?.memberIdSeparator ?? '-',
            digits: settings?.memberIdDigits ?? 4,
            startNumber: settings?.memberIdStartNumber ?? 1,
            yearMode: settings?.memberIdYearMode ?? MemberIdYearMode.NONE,
          };
          const memberCode = await allocateMemberId(tx, fmt);

          const member = await tx.member.create({
            data: {
              memberCode,
              name,
              mobile,
              gender: dto.gender ?? null,
              membershipPlanId: null,
              membershipPlanName: null,
              membershipStartDate: null,
              membershipExpiryDate: null,
              status: MemberStatus.ACTIVE,
            },
            select: BILLING_MEMBER_SELECT,
          });
          if (actor) {
            await this.audit.record(
              {
                actor,
                action: 'MEMBER_CREATED',
                targetType: 'member',
                targetId: member.id,
                summary: `Created member ${member.memberCode} (${member.name})`,
              },
              tx,
            );
          }
          return member;
        },
        { maxWait: 10_000, timeout: 15_000 },
      );
    } catch (e) {
      if (isPrismaError(e, 'P2002')) {
        throw new ConflictException('This Member ID already exists.');
      }
      throw e;
    }
  }
}

@ApiTags('members')
@Controller('members')
@Roles('ADMIN')
export class MembersController {
  constructor(private readonly members: MembersService) {}

  @Get()
  list(@Query() query: ListMembersQuery) {
    return this.members.list(query);
  }

  @Get('search')
  search(@Query() query: SearchMembersQuery) {
    return this.members.search(query.q);
  }

  @Get(':id')
  get(@Param('id', ParseUUIDPipe) id: string) {
    return this.members.get(id);
  }

  @Post()
  create(@Body() dto: CreateMemberDto) {
    return this.members.create(dto);
  }

  @Patch(':id')
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateMemberDto,
  ) {
    return this.members.update(id, dto);
  }

  @Post(':id/renew')
  @HttpCode(200)
  renew(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RenewMemberDto,
  ) {
    return this.members.renew(id, dto);
  }

  @Post(':id/archive')
  @HttpCode(200)
  archive(@Param('id', ParseUUIDPipe) id: string) {
    return this.members.archive(id);
  }

  @Post(':id/restore')
  @HttpCode(200)
  restore(@Param('id', ParseUUIDPipe) id: string) {
    return this.members.restore(id);
  }
}

@ApiTags('members')
@Controller('billing/members')
@Roles('ADMIN', 'STAFF')
export class BillingMembersController {
  constructor(private readonly members: MembersService) {}

  @Get()
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  search(@Query() query: SearchMembersQuery) {
    return this.members.searchForBilling(query.q);
  }

  @Post()
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  create(
    @Body() dto: BillingCreateMemberDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.members.createForBilling(dto, req.admin);
  }
}

@Module({
  controllers: [MembersController, BillingMembersController],
  providers: [MembersService],
  exports: [MembersService],
})
export class MembersModule {}
