# Nulweld Consumer Framework Rules

When working in a Nulweld workspace (identifiable by `nulweld.json` or `@nulweld/*` imports), follow these idioms strictly instead of guessing React, NestJS, TypeORM, Zod, or Tailwind APIs:

## 1. Anti-Hallucination API Map
- **Frontend (`@nulweld/web`):** Use `@Component()`, `@Signal()`, `@Computed()`, `@Effect()`, `inject()`, `onInit`, `onChanges`, `afterViewInit`, `onDestroy`, or `signal()` / `computed()` / `effect()`. **Never** write React-style `useSignal`, `useState`, `useEffect`, or import `react`.
- **UI & Styling (`@nulweld/components`, `@nulweld/styles`):** Compose the 38 built-in **Nulweld Components** (`Nc*`: `NcLayout`, `NcNavbar`, `NcCard`, `NcField`, `NcInput`, `NcSelect`, `NcTable`, `NcButton`, `NcDialogHost`, `NcDrawer`, `NcBreadcrumb`, `NcPopover`, `NcSkeleton`, `NcAvatar`, `NcStepper`, `NcDivider`, `NcEmptyState`, `DIALOG_TOKEN`, `TOAST_TOKEN`, `THEME_TOKEN`, etc.) and style `.scss` exclusively with `var(--...)` tokens from `@nulweld/styles/tokens.css` (call `nulweld_ui_tokens` via MCP before writing CSS). Never hardcode raw hex colors.
- **Validation (`@nulweld/schema`):** Use built-in `class-validator` / `class-transformer` decorators (`@Trim`, `@IsString`, `@MinLength`, `@IsEnum`, `@ValidateNested`, `classToSchema()`) or fluent `s.object(...)`—never `zod` or external `class-validator`.
- **Typed HTTP (`@nulweld/http`):** Use `createTypedClient<AppRoutes>()` or `createHttpClient()`—never `axios`.
- **Backend (`@nulweld/server`):** Use `@Module`, `@Controller`, `@Injectable`, `@Get`/`@Post`/`@Patch`/`@Delete`, `@Body`/`@Param`/`@Query`, `ValidationPipe`, `@UseGuards`, `@RequireRoles`, and `WebAppModule`—never `@nestjs/common` or `express`.
- **Database (`@nulweld/orm`):** Use `@Entity`, `@PrimaryGeneratedColumn`, `@Column`, `@ManyToOne`, `@OneToMany`, `DataSource`, `Repository`, `QueryBuilder`, and `sql` tagged templates—never `typeorm` or `prisma`.
- **Admin & DevTools (`@nulweld/admin`, `@nulweld/devtools`):** Always provide `authGuard` and `hiddenFields`/`readOnlyFields` to `AdminModule.forRoot()`, and keep `DevToolsModule` disabled in production.

## 2. Runtime & Workspace Boundaries
- Browser apps (`runtime: browser`, `.tsx`) must never import `node:*`, `@nulweld/orm`, `@nulweld/server`, `@nulweld/admin`, or `@nulweld/devtools`.
- Shared DTOs, schemas, and contracts live in `runtime: isomorphic` libraries under `libs/` (zero `node:*`, zero DOM globals).
- Prefer `nulweld add <source> --as <specifier>` for SHA-256 vendored browser libraries instead of external CDN URLs.

## 3. Use Built-In Live Tooling First
- Call MCP tools `nulweld_docs`, `nulweld_ui_tokens`, `nulweld_workspace_graph`, `nulweld_audit`, and `nulweld_live_introspect` whenever checking APIs, tokens, routes, entities, or boundaries.
- Prefer `--json` CLI flags (`nulweld audit --json`, `nulweld lint --json`, `nulweld show projects --json`, `nulweld db:status --json`) for fast verification.
