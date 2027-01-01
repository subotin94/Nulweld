---
name: nulweld-new-feature
description: >-
  Implement an end-to-end vertical-slice feature in a Nulweld workspace:
  shared DTOs, ORM @Entity + migration, @Injectable service + @Controller with
  ValidationPipe & RBAC, typed @nulweld/http client, Fluent .tsx/.scss UI,
  and tests. Use when building a new feature or CRUD domain module.
---

# Build a Full-Stack Nulweld Feature

1. **Map Workspace:** Call MCP `nulweld_workspace_graph` (or run `nulweld show projects --json`) to locate the shared lib, API app, and Web app.
2. **Scaffold Base Files:** Run `nulweld g resource <name> --project <api-app>` (and `--shared <shared-lib>` when a shared isomorphic lib exists) to generate idiomatic DTO, `@Entity`, `@Injectable` service, `@Controller`, `@Module`, and `node:test` files.
3. **Wire Shared Contracts (`libs/`):** Refine `class-validator` DTOs (`@Trim`, `@IsString`, `@MinLength`, `@IsEnum`, `classToSchema()`) and TypeScript record types.
4. **Wire Backend (`@nulweld/orm` + `@nulweld/server`):**
   - Import the generated module into `AppModule` and register its entity with `OrmModule`.
   - Generate and apply a migration with `nulweld db:generate <name>` and `nulweld db:migrate`.
   - Enforce `@UseGuards`, `@RequireRoles`, and `ValidationPipe({ transform: true, whitelist: true })`.
5. **Wire Frontend (`@nulweld/web` + `@nulweld/components` + `@nulweld/http`):**
   - Extend `AppRoutes` in `createTypedClient<AppRoutes>()`.
   - Build the view in `.tsx`/`.scss` using `@Component()`, `@Signal()`, `@Computed()`, `@nulweld/components` components, and verified `var(--...)` tokens (`nulweld_ui_tokens`).
6. **Verify:** Run `nulweld test`, `nulweld audit --json`, and `nulweld lint --json`.
