import {
  Body,
  Controller,
  Get,
  HttpCode,
  Post,
  Req,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Transform } from 'class-transformer';
import { IsEmail, IsString, Length, MaxLength } from 'class-validator';
import type { Response } from 'express';
import type { RequestWithId } from '../common/http.js';
import {
  type AuthenticatedRequest,
  OptionalAuth,
  REFRESH_COOKIE,
} from './auth.guard.js';
import { AuthService } from './auth.service.js';

class LoginDto {
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim().toLowerCase() : value,
  )
  @IsEmail({}, { message: 'Please enter a valid email address.' })
  @MaxLength(160)
  email: string;

  @IsString()
  @Length(1, 200)
  password: string;
}

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Post('login')
  @HttpCode(200)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  login(@Body() dto: LoginDto, @Res({ passthrough: true }) res: Response) {
    return this.auth.login(dto.email, dto.password, res);
  }

  @Post('refresh')
  @HttpCode(200)
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  refresh(
    @Req() req: AuthenticatedRequest & RequestWithId,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.auth.refresh(req.cookies?.[REFRESH_COOKIE], res, req.requestId);
  }

  @Post('logout')
  @OptionalAuth()
  @HttpCode(200)
  logout(
    @Req() req: AuthenticatedRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.auth.logout(req.admin, req.cookies?.[REFRESH_COOKIE], res);
  }

  @Get('me')
  @OptionalAuth()
  me(@Req() req: AuthenticatedRequest) {
    if (
      !req.admin ||
      (req.admin.role !== 'ADMIN' && req.admin.role !== 'STAFF')
    ) {
      throw new UnauthorizedException({
        statusCode: 401,
        message: 'Authentication required',
        // Tells the client whether calling /auth/refresh has a cookie to try, avoiding a doomed round trip.
        hasRefresh: Boolean(req.cookies?.[REFRESH_COOKIE]),
      });
    }
    const { id, fullName, email, mobile, role, active, lastLoginAt } =
      req.admin;
    return {
      id,
      fullName: fullName ?? email ?? 'User',
      email,
      mobile,
      role,
      active,
      lastLoginAt,
    };
  }
}
