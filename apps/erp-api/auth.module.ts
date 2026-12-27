import { DataSource, eq, getRepositoryToken, type Repository } from '@nulweld/orm';
import {
  IsEnum,
  classToSchema,
} from '@nulweld/schema';
import {
  AuthGuard,
  Body,
  Controller,
  Ctx,
  ForbiddenException,
  Get,
  HttpCode,
  Inject,
  Injectable,
  JwtService,
  Logger,
  Module,
  OrmModule,
  PasswordService,
  Post,
  Public,
  UnauthorizedException,
  UseGuards,
  type CanActivate,
  type ExecutionContext,
} from '@nulweld/server';
import { LoginBodySchema, LoginDto } from '@workspace/erp-shared';
import { UserEntity, type User } from './entities.ts';
import { isProductionPosture } from './env.ts';
import { DEMO_CREDENTIALS } from './seed.ts';

export { LoginBodySchema, LoginDto };

// Precomputed dummy scrypt hash matching PasswordService defaults (N=16384, r=8, p=1, 16B salt, 64B key)
// so failed logins for unknown or inactive accounts still perform full scrypt work (preventing user enumeration).
const DUMMY_SCRYPT_HASH = `scrypt$16384$8$1$${'00'.repeat(16)}$${'00'.repeat(64)}`;

export interface SafeUserProfile {
  id: string;
  email: string;
  fullName: string;
  role: string;
  permissions: string[];
  active: boolean;
  createdAt: Date | string;
}

export function userHasPermission(user: any, permission: string): boolean {
  if (!user) return false;
  if (typeof user.hasPermission === 'function') {
    return Boolean(user.hasPermission(permission));
  }
  if (Array.isArray(user.permissions)) {
    return user.permissions.includes(permission);
  }
  return false;
}

function toSafeUser(user: any): SafeUserProfile {
  return {
    id: user.id,
    email: user.email,
    fullName: user.fullName,
    role: user.role,
    permissions: Array.isArray(user.permissions) ? [...user.permissions] : [],
    active: Boolean(user.active),
    createdAt: user.createdAt,
  };
}

/**
 * Look up the active database user for a verified JWT payload (or userId),
 * immediately revoking deactivated/deleted users and reflecting live DB role/permissions.
 */
export async function resolveActiveUserFromPayload(
  dataSource: DataSource | null,
  payload: Record<string, any> | null,
): Promise<Record<string, any> | null> {
  if (!dataSource || !payload) return null;
  const userId = typeof payload.sub === 'string' && payload.sub.trim() ? payload.sub.trim() : '';
  if (!userId) return null;

  const usersRepo = dataSource.getRepository(UserEntity);
  const dbUser = await usersRepo.findOne({
    where: { id: eq(userId) },
  });
  if (!dbUser || !dbUser.active) {
    return null;
  }

  const permissions = Array.isArray(dbUser.permissions) ? [...dbUser.permissions] : [];
  return {
    ...payload,
    id: dbUser.id,
    sub: dbUser.id,
    email: dbUser.email,
    fullName: dbUser.fullName,
    role: dbUser.role,
    permissions,
    active: true,
    hasRole: (role: string) => dbUser.role === role,
    hasPermission: (perm: string) => permissions.includes(perm),
  };
}

export class DemoLoginDto {
  @IsEnum(['admin', 'viewer'] as const)
  persona!: 'admin' | 'viewer';
}

export const DemoLoginBodySchema = classToSchema(DemoLoginDto);

@Injectable()
export class AuthService {
  private readonly logger: Logger;

  constructor(
    @Inject(getRepositoryToken(UserEntity)) private readonly usersRepo: Repository<User>,
    private readonly passwordService: PasswordService,
    private readonly jwtService: JwtService,
    logger: Logger,
  ) {
    this.logger = logger.child('AuthService');
  }

  async login(email: string, password: string) {
    const normalizedEmail = email.trim().toLowerCase();
    const user = await this.usersRepo.findOne({
      where: { email: eq(normalizedEmail) },
      addSelect: ['passwordHash'],
    });

    if (!user || !user.active || typeof user.passwordHash !== 'string') {
      await this.passwordService.verify(password, DUMMY_SCRYPT_HASH);
      throw new UnauthorizedException('Invalid email or password');
    }

    const valid = await this.passwordService.verify(password, user.passwordHash);
    if (!valid) {
      throw new UnauthorizedException('Invalid email or password');
    }

    const permissions = Array.isArray(user.permissions) ? user.permissions : [];
    const accessToken = this.jwtService.sign({
      sub: user.id,
      email: user.email,
      fullName: user.fullName,
      role: user.role,
      permissions,
    });

    this.logger.info('User authenticated', { email: user.email, role: user.role });

    return {
      accessToken,
      tokenType: 'Bearer' as const,
      user: toSafeUser(user),
    };
  }

  /**
   * Non-production quick-login for seeded demo personas (strictly disabled in production).
   * Eliminates hardcoded plaintext passwords from the browser bundle.
   */
  async loginDemoPersona(personaKey: 'admin' | 'viewer') {
    if (isProductionPosture()) {
      throw new ForbiddenException('Demo quick-login is disabled in production');
    }
    const target = personaKey === 'admin' ? DEMO_CREDENTIALS.admin : DEMO_CREDENTIALS.viewer;
    const user = await this.usersRepo.findOne({
      where: { email: eq(target.email) },
    });
    if (!user || !user.active) {
      throw new UnauthorizedException('Demo persona account is unavailable or inactive');
    }

    const permissions = Array.isArray(user.permissions) ? user.permissions : [];
    const accessToken = this.jwtService.sign({
      sub: user.id,
      email: user.email,
      fullName: user.fullName,
      role: user.role,
      permissions,
    });

    this.logger.info('Demo persona authenticated', { email: user.email, role: user.role });

    return {
      accessToken,
      tokenType: 'Bearer' as const,
      user: toSafeUser(user),
    };
  }

  async getProfile(userId: string): Promise<SafeUserProfile> {
    const user = await this.usersRepo.findOne({
      where: { id: eq(userId) },
    });
    if (!user || !user.active) {
      throw new UnauthorizedException('User account is inactive or no longer exists');
    }
    return toSafeUser(user);
  }
}

/**
 * Mandatory guard passed to `AdminModule.forRoot({ authGuard: AdminAuthGuard })`.
 * Authenticates the Bearer JWT via `AuthGuard` (401 when missing/invalid) and verifies
 * `admin.access` permission (403 when lacking access).
 */
@Injectable()
export class AdminAuthGuard implements CanActivate {
  constructor(private readonly authGuard: AuthGuard) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    await this.authGuard.canActivate(ctx);
    const user = ctx.user;
    if (!user) {
      throw new UnauthorizedException('Authentication required for Admin Panel');
    }
    if (!userHasPermission(user, 'admin.access')) {
      throw new ForbiddenException('Missing required permission: admin.access');
    }
    return true;
  }
}

@Controller({ prefix: '/api/auth', name: 'AuthController', tags: ['Auth'] })
export class DemoAuthController {
  constructor(private readonly authService: AuthService) {}

  @Post('/login', { summary: 'Authenticate user and issue HS256 JWT Bearer token' })
  @Public()
  @HttpCode(200)
  login(@Body(LoginDto) body: LoginDto) {
    return this.authService.login(body.email, body.password);
  }

  @Post('/demo-login', { summary: 'Authenticate a seeded demo persona (strictly non-production)' })
  @Public()
  @HttpCode(200)
  demoLogin(@Body(DemoLoginDto) body: DemoLoginDto) {
    return this.authService.loginDemoPersona(body.persona);
  }

  @Get('/me', { summary: 'Return currently authenticated user profile and RBAC permissions' })
  @UseGuards(AuthGuard)
  me(@Ctx() ctx: ExecutionContext) {
    return this.authService.getProfile(String(ctx.user.sub || ctx.user.id));
  }

  @Get('/personas', { summary: 'Return non-sensitive demo account hints for the quick-login bar (non-production only)' })
  @Public()
  personas() {
    if (isProductionPosture()) {
      return { demoMode: false, personas: [] };
    }
    return {
      demoMode: true,
      personas: [
        {
          key: 'admin',
          label: 'Admin',
          fullName: DEMO_CREDENTIALS.admin.fullName,
          email: DEMO_CREDENTIALS.admin.email,
          role: DEMO_CREDENTIALS.admin.role,
          description: 'Full read/write/confirm/delete + Admin Panel mutations',
        },
        {
          key: 'viewer',
          label: 'Viewer',
          fullName: DEMO_CREDENTIALS.viewer.fullName,
          email: DEMO_CREDENTIALS.viewer.email,
          role: DEMO_CREDENTIALS.viewer.role,
          description: 'Read-only API & Admin access (mutations return 403 Forbidden)',
        },
      ],
    };
  }
}

@Module({
  name: 'DemoAuthModule',
  imports: [OrmModule.forFeature([UserEntity])],
  controllers: [DemoAuthController],
  providers: [AuthService, AdminAuthGuard],
  exports: [AuthService, AdminAuthGuard],
})
export class DemoAuthModule {}
