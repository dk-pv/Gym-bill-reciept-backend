import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Ip,
  Module,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  Res,
  StreamableFile,
} from '@nestjs/common';
import { ApiHeader, ApiProduces, ApiQuery, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { type AuthenticatedRequest, Roles } from '../auth/auth.guard.js';
import { ReceiptsService } from './receipts.service.js';
import {
  ConcurrencyLimiter,
  MAX_CONCURRENT_PDF_RENDERS,
  PDF_RATE_LIMIT,
  PDF_RATE_TTL_MS,
  PDF_RETRY_AFTER_SECONDS,
} from './pdf-limiter.js';
import { PdfFormat, renderReceiptPdf } from './receipt-pdf.js';
import { FontsController } from './receipt-fonts.js';
import {
  CreateReceiptDto,
  DeleteReceiptDto,
  ListReceiptsQuery,
  QuoteReceiptDto,
  ReissueReceiptDto,
  VoidReceiptDto,
} from './receipts.dto.js';

const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{8,100}$/;

function idempotencyKey(value: string | undefined): string {
  if (!value || !IDEMPOTENCY_KEY.test(value)) {
    throw new BadRequestException(
      'Idempotency-Key header is required (8-100 of A-Z a-z 0-9 _ -)',
    );
  }
  return value;
}

const IdempotencyHeader = () =>
  ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    description: 'Unique per receipt attempt (e.g. a UUID); retries reuse it.',
  });

@ApiTags('receipts')
@Controller('receipts')
@Roles('ADMIN', 'STAFF')
export class ReceiptsController {
  private readonly pdfLimiter = new ConcurrencyLimiter(
    MAX_CONCURRENT_PDF_RENDERS,
  );

  constructor(private readonly receipts: ReceiptsService) {}

  /** Calculates totals for the billing screen without saving anything. */
  @Post('quote')
  @HttpCode(200)
  quote(@Body() dto: QuoteReceiptDto, @Req() req: AuthenticatedRequest) {
    return this.receipts.quote(dto, req.admin!);
  }

  /** Issues a receipt. Retrying with the same Idempotency-Key returns the same receipt. */
  @Post()
  @IdempotencyHeader()
  create(
    @Body() dto: CreateReceiptDto,
    @Headers('idempotency-key') key: string | undefined,
    @Ip() client: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.receipts.issue(
      dto,
      idempotencyKey(key),
      client,
      undefined,
      req.admin!,
    );
  }

  /** Receipt history, newest first. ADMIN sees all; STAFF sees only own receipts. */
  @Get()
  list(@Query() query: ListReceiptsQuery, @Req() req: AuthenticatedRequest) {
    return this.receipts.list(query, req.admin);
  }

  @Get(':id')
  get(@Param('id', ParseUUIDPipe) id: string, @Req() req: AuthenticatedRequest) {
    return this.receipts.getForUser(id, req.admin!);
  }

  /** The receipt as a PDF, for download, printing or WhatsApp sharing. */
  @Get(':id/pdf')
  @Throttle({ default: { limit: PDF_RATE_LIMIT, ttl: PDF_RATE_TTL_MS } })
  @ApiProduces('application/pdf')
  @ApiQuery({ name: 'format', enum: ['a4', 'thermal'], required: false })
  async pdf(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: AuthenticatedRequest,
    @Res({ passthrough: true }) res: Response,
    @Query('format') format?: string,
  ) {
    if (format !== undefined && format !== 'a4' && format !== 'thermal') {
      throw new BadRequestException('format must be a4 or thermal');
    }
    const receipt = await this.receipts.getForUser(id, req.admin!);
    const pdf = await this.pdfLimiter.run(
      async () =>
        renderReceiptPdf(
          receipt,
          (format ?? 'thermal') as PdfFormat,
          await this.receipts.receiptImages(receipt),
        ),
      () => res.setHeader('Retry-After', PDF_RETRY_AFTER_SECONDS),
    );
    return new StreamableFile(pdf, {
      type: 'application/pdf',
      disposition: `inline; filename="${receipt.receiptNumber.replaceAll('/', '-')}.pdf"`,
    });
  }

  /** Voids an issued receipt. Preserved for API compatibility. */
  @Post(':id/void')
  @Roles('ADMIN')
  @HttpCode(200)
  void(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: VoidReceiptDto,
    @Ip() client: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.receipts.void(id, dto.reason, client, req.admin);
  }

  /** Permanently deletes a receipt and its line items inside an atomic transaction. ADMIN only. */
  @Delete(':id')
  @Roles('ADMIN')
  @HttpCode(200)
  remove(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DeleteReceiptDto,
    @Ip() client: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.receipts.hardDelete(id, dto.reason, client, req.admin!);
  }

  /** Corrects a receipt: voids it (if still issued) and issues its replacement atomically. */
  @Post(':id/reissue')
  @IdempotencyHeader()
  reissue(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() { reason, ...dto }: ReissueReceiptDto,
    @Headers('idempotency-key') key: string | undefined,
    @Ip() client: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.receipts.issue(
      dto,
      idempotencyKey(key),
      client,
      {
        originalId: id,
        reason,
      },
      req.admin!,
    );
  }
}

@ApiTags('receipts')
@Controller('admin/receipts')
@Roles('ADMIN')
export class AdminReceiptsController {
  constructor(private readonly receipts: ReceiptsService) {}

  /** Full saved receipt history with search, date filters, status, and payment method filters. */
  @Get()
  list(@Query() query: ListReceiptsQuery) {
    return this.receipts.list(query);
  }
}

@ApiTags('receipts')
@Controller('admin/dashboard')
@Roles('ADMIN')
export class AdminDashboardController {
  constructor(private readonly receipts: ReceiptsService) {}

  /** Admin dashboard KPIs and recent saved receipts (IST calendar bounds). */
  @Get()
  summary() {
    return this.receipts.dashboard();
  }
}

@ApiTags('receipts')
@Controller('staff/dashboard')
@Roles('ADMIN', 'STAFF')
export class StaffDashboardController {
  constructor(private readonly receipts: ReceiptsService) {}

  /** Staff billing dashboard KPIs and recent receipts scoped to the logged-in user. */
  @Get()
  summary(@Req() req: AuthenticatedRequest) {
    return this.receipts.dashboard(req.admin!.id);
  }
}

@Module({
  controllers: [
    ReceiptsController,
    AdminReceiptsController,
    AdminDashboardController,
    StaffDashboardController,
    FontsController,
  ],
  providers: [ReceiptsService],
})
export class ReceiptsModule {}
