import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  CLASS_SCHEMA_SYMBOL,
  ClassValidationError,
  ClassObjectSchema,
  ObjectSchema,
  SchemaValidationError,
  isStandardSchema,
  validateStandardSchema,
  IsDefined,
  IsOptional,
  IsNullable,
  IsString,
  IsNumber,
  IsInt,
  IsBoolean,
  IsDate,
  IsArray,
  IsObject,
  IsEnum,
  IsNotEmpty,
  MinLength,
  MaxLength,
  Length,
  IsEmail,
  IsUrl,
  IsUUID,
  Matches,
  IsIn,
  Min,
  Max,
  IsPositive,
  IsNegative,
  ArrayMinSize,
  ArrayMaxSize,
  ValidateNested,
  Type,
  Transform,
  Trim,
  ToLowerCase,
  ToNumber,
  ToBoolean,
  ToDate,
  Default,
  Expose,
  Exclude,
  isDtoClass,
  plainToInstance,
  instanceToPlain,
  validate,
  validateSync,
  validateOrReject,
  classToSchema,
  s,
} from '../../packages/schema/index.js';
import {
  OrderStatus,
  AddressDto,
  OrderLineDto,
  BaseAuditedDto,
  CreateOrderDto,
  UpdateOrderDto,
  PublicUserDto,
  SecretHolderDto,
  GroupedDto,
  TransformOrderDto,
  TreeNodeDto,
  BareDecoratorsDto,
} from './_dto-fixtures.ts';

function validOrderPayload(overrides = {}) {
  return {
    email: '  Buyer@Example.COM ',
    customerName: '  Acme Corp  ',
    shippingAddress: {
      street: '  123 Main St  ',
      city: 'Berlin',
      zip: '10115',
    },
    items: [
      { sku: '  AB-1001 ', quantity: '3', unitPrice: '49.95' },
    ],
    ...overrides,
  };
}

describe('@nulweld/schema — class-validator / class-transformer DTOs', () => {
  it('detects decorated DTO classes via isDtoClass() and CLASS_SCHEMA_SYMBOL', () => {
    class PlainClass {
      x = 1;
    }

    assert.equal(isDtoClass(CreateOrderDto), true);
    assert.equal(isDtoClass(UpdateOrderDto), true);
    assert.equal(isDtoClass(PublicUserDto), true);
    assert.equal(isDtoClass(BareDecoratorsDto), true);
    assert.equal(isDtoClass(PlainClass), false);
    assert.equal(isDtoClass(null), false);
    assert.equal(isDtoClass({}), false);
    assert.equal(typeof CLASS_SCHEMA_SYMBOL, 'symbol');
    assert.equal(CLASS_SCHEMA_SYMBOL, Symbol.for('nulweld.schema.class'));
  });

  it('hydrates real TypeScript decorated DTOs, applies transforms/defaults, and validates cleanly', async () => {
    const dto = plainToInstance(CreateOrderDto, validOrderPayload({
      expedited: 'true',
      requestedDeliveryAt: '2026-06-15T10:30:00.000Z',
      notes: null,
      callbackUrl: 'https://hooks.example.com/orders',
      tags: ['vip', 'eu'],
      metadata: { source: 'web' },
    }));

    assert.ok(dto instanceof CreateOrderDto);
    assert.ok(dto instanceof BaseAuditedDto);
    assert.equal(dto.email, 'buyer@example.com');
    assert.equal(dto.customerName, 'Acme Corp');
    assert.equal(dto.status, OrderStatus.DRAFT);
    assert.equal(dto.currency, 'EUR');
    assert.equal(dto.expedited, true);
    assert.ok(dto.requestedDeliveryAt instanceof Date);
    assert.equal(dto.notes, null);
    assert.ok(dto.shippingAddress instanceof AddressDto);
    assert.equal(dto.shippingAddress.street, '123 Main St');
    assert.ok(dto.items[0] instanceof OrderLineDto);
    assert.equal(dto.items[0].sku, 'AB-1001');
    assert.equal(dto.items[0].quantity, 3);
    assert.equal(dto.items[0].unitPrice, 49.95);

    const syncErrors = validateSync(dto);
    assert.deepEqual(syncErrors, []);

    const asyncErrors = await validate(dto);
    assert.deepEqual(asyncErrors, []);

    await assert.doesNotReject(() => validateOrReject(dto));
  });

  it('supports bare decorators without parentheses (@IsString, @IsInt, @IsDefined, etc.)', () => {
    const ok = plainToInstance(BareDecoratorsDto, {
      title: 'Hello',
      count: 42,
      active: true,
      scheduledAt: new Date('2026-01-01T00:00:00Z'),
    });
    assert.deepEqual(validateSync(ok), []);

    const bad = plainToInstance(BareDecoratorsDto, {
      title: '',
      count: 3.14,
      active: 'yes',
      scheduledAt: 'not-a-date',
    });
    const errors = validateSync(bad);
    assert.equal(errors.length, 4);
    assert.ok(errors.find((e) => e.property === 'title')?.constraints.isNotEmpty);
    assert.ok(errors.find((e) => e.property === 'count')?.constraints.isInt);
    assert.ok(errors.find((e) => e.property === 'active')?.constraints.isBoolean);
    assert.ok(errors.find((e) => e.property === 'scheduledAt')?.constraints.isDate);
  });

  it('executes stacked transforms top-to-bottom and deep-clones @Default non-primitives', () => {
    const a = plainToInstance(TransformOrderDto, { code: '  HeLLo  ' });
    const b = plainToInstance(TransformOrderDto, { code: '  WoRLd  ' });

    assert.equal(a.code, 'prefix:hello');
    assert.equal(b.code, 'prefix:world');

    // Deep clone isolation across instances
    assert.notEqual(a.config, b.config);
    assert.notEqual(a.config.flags, b.config.flags);
    a.config.flags.push('mutated');
    assert.deepEqual(b.config.flags, ['default']);

    // Default array isolation on CreateOrderDto
    const o1 = plainToInstance(CreateOrderDto, validOrderPayload());
    const o2 = plainToInstance(CreateOrderDto, validOrderPayload());
    assert.notEqual(o1.tags, o2.tags);
    o1.tags.push('only-o1');
    assert.deepEqual(o2.tags, []);
  });

  it('validates nested @ValidateNested + @Type errors with accurate child trees & flattened issue paths', async () => {
    const bad = plainToInstance(CreateOrderDto, validOrderPayload({
      email: 'not-an-email',
      customerName: 'A',
      status: 'unknown',
      currency: 'JPY',
      shippingAddress: { street: 'X', city: '' },
      items: [
        { sku: 'AB-1001', quantity: 2, unitPrice: 10 },
        { sku: 'bad_sku', quantity: -5, unitPrice: -1 },
      ],
      tags: ['ok', 123],
    }));

    const errors = validateSync(bad);
    assert.ok(errors.every((e) => e instanceof ClassValidationError));

    const addrErr = errors.find((e) => e.property === 'shippingAddress');
    assert.ok(addrErr);
    assert.equal(addrErr.children.length, 2);
    assert.ok(addrErr.children.find((c) => c.property === 'street')?.constraints.minLength);
    assert.ok(addrErr.children.find((c) => c.property === 'city')?.constraints.isNotEmpty);

    const itemsErr = errors.find((e) => e.property === 'items');
    assert.ok(itemsErr);
    assert.equal(itemsErr.children.length, 1);
    assert.equal(itemsErr.children[0].property, '1');
    assert.ok(itemsErr.children[0].children.find((c) => c.property === 'sku')?.constraints.matches);
    assert.equal(
      itemsErr.children[0].children.find((c) => c.property === 'sku')?.constraints.matches,
      'sku must match pattern AA-1234',
    );
    assert.ok(itemsErr.children[0].children.find((c) => c.property === 'quantity')?.constraints.isPositive);
    assert.ok(itemsErr.children[0].children.find((c) => c.property === 'unitPrice')?.constraints.min);

    const tagsErr = errors.find((e) => e.property === 'tags');
    assert.ok(tagsErr?.constraints.isString);

    // validateOrReject throws SchemaValidationError with dotted/indexed paths
    await assert.rejects(
      () => validateOrReject(bad),
      (err) => {
        assert.ok(err instanceof SchemaValidationError);
        const skuIssue = err.issues.find(
          (i) => i.path.join('.') === 'items.1.sku' && i.code === 'matches',
        );
        assert.ok(skuIssue, `expected items.1.sku issue, got ${JSON.stringify(err.issues)}`);
        const streetIssue = err.issues.find(
          (i) => i.path.join('.') === 'shippingAddress.street' && i.code === 'minLength',
        );
        assert.ok(streetIssue);
        return true;
      },
    );
  });

  it('enforces @IsUrl safe protocol allowlist (http/https only by default)', () => {
    for (const unsafeUrl of [
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      'vbscript:msgbox(1)',
      'ftp://files.example.com/a.zip',
      'not a url',
    ]) {
      const dto = plainToInstance(CreateOrderDto, validOrderPayload({ callbackUrl: unsafeUrl }));
      const errs = validateSync(dto);
      assert.ok(
        errs.some((e) => e.property === 'callbackUrl' && e.constraints.isUrl),
        `expected @IsUrl to reject "${unsafeUrl}"`,
      );
    }

    for (const safeUrl of ['https://example.com/hook', 'http://localhost:3000/cb?x=1']) {
      const dto = plainToInstance(CreateOrderDto, validOrderPayload({ callbackUrl: safeUrl }));
      assert.deepEqual(validateSync(dto), []);
    }

    // Custom protocols option
    class CustomUrlDto {
      url;
    }
    IsUrl({ protocols: ['https:', 'wss:'] })(CustomUrlDto.prototype, 'url');
    assert.deepEqual(validateSync(plainToInstance(CustomUrlDto, { url: 'wss://live.example.com' })), []);
    assert.equal(validateSync(plainToInstance(CustomUrlDto, { url: 'http://example.com' })).length, 1);
  });

  it('supports class inheritance without mutating parent metadata', () => {
    const updateValid = plainToInstance(UpdateOrderDto, validOrderPayload({
      id: '0194f2a8-7c1b-7000-8000-123456789abc',
      creditAdjustment: '-12.5',
    }));
    assert.equal(updateValid.creditAdjustment, -12.5);
    assert.deepEqual(validateSync(updateValid), []);

    // UpdateOrderDto requires `id` and negative `creditAdjustment`
    const updateBad = plainToInstance(UpdateOrderDto, validOrderPayload({
      creditAdjustment: 5,
    }));
    const updateErrs = validateSync(updateBad);
    assert.ok(updateErrs.some((e) => e.property === 'id' && e.constraints.isDefined));
    assert.ok(updateErrs.some((e) => e.property === 'creditAdjustment' && e.constraints.isNegative));

    // Parent CreateOrderDto MUST NOT require `id` or know about `creditAdjustment`
    const parentDto = plainToInstance(CreateOrderDto, validOrderPayload());
    assert.deepEqual(validateSync(parentDto), []);
    const parentSchema = classToSchema(CreateOrderDto);
    assert.equal('id' in parentSchema.shape, false);
    assert.equal('creditAdjustment' in parentSchema.shape, false);
    assert.equal('email' in parentSchema.shape, true);

    const childSchema = classToSchema(UpdateOrderDto);
    assert.equal('id' in childSchema.shape, true);
    assert.equal('email' in childSchema.shape, true);
  });

  it('respects @Exclude, @Expose (with rename & groups), and toPlainOnly transforms in plainToInstance() & instanceToPlain()', () => {
    // Class-level @Exclude() with explicit @Expose(): unexposed fields must NOT be mass-assigned in plainToInstance()
    const pub = plainToInstance(PublicUserDto, {
      id: '550e8400-e29b-41d4-a716-446655440000',
      user_email: '  Alice@Example.com ',
      role: 'superadmin',
      passwordHash: 'bcrypt$secret',
    });
    assert.equal(pub.id, '550e8400-e29b-41d4-a716-446655440000');
    assert.equal(pub.email, 'alice@example.com');
    assert.equal(pub.passwordHash, undefined);
    assert.equal(pub.role, undefined);

    // With groups: ['admin'], @Expose({ groups: ['admin'] }) role is populated, while passwordHash remains excluded
    const pubAdmin = plainToInstance(
      PublicUserDto,
      {
        id: '550e8400-e29b-41d4-a716-446655440000',
        user_email: '  Alice@Example.com ',
        role: 'superadmin',
        passwordHash: 'bcrypt$secret',
      },
      { groups: ['admin'] },
    );
    assert.equal(pubAdmin.role, 'superadmin');
    assert.equal(pubAdmin.passwordHash, undefined);

    // Server-side assignment of internal fields before serialization is still stripped by instanceToPlain()
    pubAdmin.passwordHash = 'bcrypt$secret';
    assert.deepEqual(validateSync(pubAdmin), []);

    const plainDefault = instanceToPlain(pubAdmin);
    assert.deepEqual(plainDefault, {
      id: '550e8400-e29b-41d4-a716-446655440000',
      user_email: 'alice@example.com',
    });
    assert.equal('passwordHash' in plainDefault, false);
    assert.equal('role' in plainDefault, false);

    const plainAdmin = instanceToPlain(pubAdmin, { groups: ['admin'] });
    assert.deepEqual(plainAdmin, {
      id: '550e8400-e29b-41d4-a716-446655440000',
      user_email: 'alice@example.com',
      role: 'superadmin',
    });

    // Property-level bare @Exclude blocks mass assignment in plainToInstance(), while @Exclude({ toPlainOnly: true }) allows it
    const holder = plainToInstance(SecretHolderDto, {
      username: 'alice',
      password: 'top-secret',
      apiSecret: 'sk_live_123',
      createdAt: '2026-05-01T12:00:00.000Z',
    });
    assert.equal(holder.password, undefined);
    assert.equal(holder.apiSecret, 'sk_live_123');
    assert.ok(holder.createdAt instanceof Date);

    // Even when password is set internally on the instance, instanceToPlain() strips both password and apiSecret
    holder.password = 'top-secret';
    const serialized = instanceToPlain(holder);
    assert.deepEqual(serialized, {
      username: 'alice',
      createdAt: '2026-05-01T12:00:00.000Z',
    });
    assert.equal('password' in serialized, false);
    assert.equal('apiSecret' in serialized, false);
  });

  it('supports validation groups, always, skipMissingProperties, and stopAtFirstError', () => {
    const dto = plainToInstance(GroupedDto, { name: 'a', reason: 123, tenantId: 42 });

    // Create group: enforces name minLength + isString, tenantId (always), skips reason (update only)
    const createErrs = validateSync(dto, { groups: ['create'] });
    assert.ok(createErrs.some((e) => e.property === 'name' && e.constraints.minLength));
    assert.ok(createErrs.some((e) => e.property === 'tenantId' && e.constraints.isString));
    assert.equal(createErrs.some((e) => e.property === 'reason'), false);

    // Update group: enforces reason + tenantId, allows short name
    const updateErrs = validateSync(dto, { groups: ['update'] });
    assert.equal(updateErrs.some((e) => e.property === 'name'), false);
    assert.ok(updateErrs.some((e) => e.property === 'reason' && e.constraints.isString));
    assert.ok(updateErrs.some((e) => e.property === 'tenantId'));

    // skipMissingProperties
    const partial = plainToInstance(CreateOrderDto, { email: 'valid@example.com' });
    assert.deepEqual(validateSync(partial, { skipMissingProperties: true }), []);

    // stopAtFirstError
    class MultiRuleDto {
      code;
    }
    IsString()(MultiRuleDto.prototype, 'code');
    MinLength(5)(MultiRuleDto.prototype, 'code');
    Matches(/^[A-Z]+$/)(MultiRuleDto.prototype, 'code');

    const badMulti = plainToInstance(MultiRuleDto, { code: 123 });
    const allErrs = validateSync(badMulti);
    assert.equal(Object.keys(allErrs[0].constraints).length, 3);
    const firstOnly = validateSync(badMulti, { stopAtFirstError: true });
    assert.equal(Object.keys(firstOnly[0].constraints).length, 1);
  });

  it('blocks prototype pollution and mass assignment under whitelist / forbidNonWhitelisted', () => {
    const poisoned = JSON.parse(
      JSON.stringify(validOrderPayload({
        extraHackerKey: 'nope',
        internalUntouchedField: 'overwritten',
      })).replace('{', '{"__proto__":{"polluted":true},'),
    );

    // plainToInstance with whitelist strips extraneous & undecorated fields and never pollutes Object.prototype
    const whitelisted = plainToInstance(CreateOrderDto, poisoned, { whitelist: true });
    assert.equal(({}).polluted, undefined);
    assert.equal('extraHackerKey' in whitelisted, false);
    assert.equal(whitelisted.internalUntouchedField, 'server-only');

    // forbidNonWhitelisted rejects undecorated fields & nested unknown keys with exact paths
    assert.throws(
      () => plainToInstance(CreateOrderDto, validOrderPayload({
        internalUntouchedField: 'hijack',
      }), { forbidNonWhitelisted: true }),
      (err) => {
        assert.ok(err instanceof SchemaValidationError);
        assert.equal(err.issues[0].path.join('.'), 'internalUntouchedField');
        assert.equal(err.issues[0].code, 'whitelistValidation');
        return true;
      },
    );

    assert.throws(
      () => plainToInstance(CreateOrderDto, validOrderPayload({
        items: [
          { sku: 'AB-1001', quantity: 1, unitPrice: 10 },
          { sku: 'AB-1002', quantity: 2, unitPrice: 20, injected: true },
        ],
      }), { forbidNonWhitelisted: true }),
      (err) => {
        assert.ok(err instanceof SchemaValidationError);
        assert.equal(err.issues[0].path.join('.'), 'items.1.injected');
        return true;
      },
    );

    // classToSchema rejects nested __proto__ explicitly with forbidden_key
    const schema = classToSchema(CreateOrderDto);
    const pollutedNested = JSON.parse(
      JSON.stringify(validOrderPayload()).replace('"Berlin"', '"Berlin","__proto__":{"p":1}'),
    );
    const res = schema.safeParse(pollutedNested);
    assert.equal(res.ok, false);
    assert.equal(res.issues[0].code, 'forbidden_key');
    assert.deepEqual(res.issues[0].path, ['shippingAddress', '__proto__']);
    assert.equal(({}).p, undefined);
  });

  it('compiles DTO classes via classToSchema() into real ObjectSchema with ~standard & toJsonSchema()', async () => {
    const schema = classToSchema(CreateOrderDto);
    assert.ok(schema instanceof ObjectSchema);
    assert.ok(schema instanceof ClassObjectSchema);
    assert.equal(isStandardSchema(schema), true);

    // parse() returns genuine instanceof CreateOrderDto with nested instances
    const parsed = schema.parse(validOrderPayload({ extraStripped: 'gone' }));
    assert.ok(parsed instanceof CreateOrderDto);
    assert.ok(parsed.shippingAddress instanceof AddressDto);
    assert.ok(parsed.items[0] instanceof OrderLineDto);
    assert.equal('extraStripped' in parsed, false);

    // .strict() enforces forbidNonWhitelisted
    const strictRes = schema.strict().safeParse(validOrderPayload({ unknownField: 1 }));
    assert.equal(strictRes.ok, false);
    assert.equal(strictRes.issues[0].code, 'whitelistValidation');
    assert.deepEqual(strictRes.issues[0].path, ['unknownField']);

    // .passthrough() keeps unknown keys (still blocking __proto__)
    const passVal = schema.passthrough().parse(validOrderPayload({ customPassthrough: 42 }));
    assert.equal(passVal.customPassthrough, 42);

    // Standard Schema v1 validation (both raw ~standard.validate and validateStandardSchema helper)
    const rawStdOk = schema['~standard'].validate(validOrderPayload());
    assert.equal('issues' in rawStdOk, false);
    assert.ok(rawStdOk.value instanceof CreateOrderDto);

    const stdOk = await validateStandardSchema(schema, validOrderPayload());
    assert.equal(stdOk.ok, true);
    assert.ok(stdOk.data instanceof CreateOrderDto);

    const stdFail = await validateStandardSchema(schema, { email: 'bad' });
    assert.equal(stdFail.ok, false);
    assert.ok(Array.isArray(stdFail.issues) && stdFail.issues.length > 0);

    // OpenAPI / JSON Schema export
    const jsonSchema = schema.toJsonSchema();
    assert.equal(jsonSchema.type, 'object');
    assert.equal(jsonSchema.properties.email.type, 'string');
    assert.equal(jsonSchema.properties.email.format, 'email');
    assert.equal(jsonSchema.properties.customerName.minLength, 3);
    assert.equal(jsonSchema.properties.customerName.maxLength, 64);
    assert.deepEqual(jsonSchema.properties.status.enum, ['draft', 'confirmed', 'shipped']);
    assert.deepEqual(jsonSchema.properties.currency.enum, ['EUR', 'USD', 'GBP']);
    assert.equal(jsonSchema.properties.shippingAddress.type, 'object');
    assert.equal(jsonSchema.properties.items.type, 'array');
    assert.equal(jsonSchema.properties.items.minItems, 1);
    assert.equal(jsonSchema.properties.items.maxItems, 25);
    assert.equal(jsonSchema.properties.items.items.type, 'object');
    assert.equal(jsonSchema.properties.items.items.properties.quantity.type, 'integer');
    assert.ok(jsonSchema.required.includes('email'));
    assert.ok(jsonSchema.required.includes('customerName'));
    assert.equal(jsonSchema.required.includes('callbackUrl'), false);

    // describeSchema()
    const desc = schema.describeSchema();
    assert.equal(desc.kind, 'object');
    assert.equal(desc.fields.email.kind, 'string');
    assert.equal(desc.fields.items.kind, 'array');

    // Circular self-referencing DTO does not infinite-loop
    const treeSchema = classToSchema(TreeNodeDto);
    const tree = treeSchema.parse({ label: 'leaf', parent: { label: 'root' } });
    assert.ok(tree instanceof TreeNodeDto);
    assert.ok(tree.parent instanceof TreeNodeDto);
    assert.equal(tree.parent.label, 'root');
  });

  it('handles TypeScript-style numeric reverse-mapped enums and @IsNumber edge cases (NaN/Infinity)', () => {
    const NumericEnum = { LOW: 0, MEDIUM: 1, HIGH: 2, 0: 'LOW', 1: 'MEDIUM', 2: 'HIGH' };

    class PriorityDto {
      level;
      score;
      decimal;
    }
    IsEnum(NumericEnum)(PriorityDto.prototype, 'level');
    IsNumber()(PriorityDto.prototype, 'score');
    IsNumber({ maxDecimalPlaces: 2 })(PriorityDto.prototype, 'decimal');

    assert.deepEqual(validateSync(plainToInstance(PriorityDto, { level: 1, score: 10.5, decimal: 1.25 })), []);

    // Reverse key string 'LOW' must NOT be accepted as a valid enum value
    const badEnum = validateSync(plainToInstance(PriorityDto, { level: 'LOW', score: Number.NaN, decimal: 1.234 }));
    assert.equal(badEnum.length, 3);
    assert.ok(badEnum.find((e) => e.property === 'level')?.constraints.isEnum);
    assert.ok(badEnum.find((e) => e.property === 'score')?.constraints.isNumber);
    assert.ok(badEnum.find((e) => e.property === 'decimal')?.constraints.isNumber);

    const infErr = validateSync(plainToInstance(PriorityDto, { level: 0, score: Number.POSITIVE_INFINITY, decimal: 2 }));
    assert.equal(infErr.length, 1);
    assert.ok(infErr[0].constraints.isNumber);
  });

  it('covers @IsUUID version checks, @ToNumber/@ToBoolean/@ToDate edge cases, and validateSync whitelist cleanup', () => {
    class EdgeDto {
      v4Id;
      num;
      flag;
      when;
    }
    IsUUID('4')(EdgeDto.prototype, 'v4Id');
    ToNumber()(EdgeDto.prototype, 'num');
    IsNumber()(EdgeDto.prototype, 'num');
    ToBoolean()(EdgeDto.prototype, 'flag');
    IsBoolean()(EdgeDto.prototype, 'flag');
    ToDate()(EdgeDto.prototype, 'when');
    IsDate()(EdgeDto.prototype, 'when');

    const ok = plainToInstance(EdgeDto, {
      v4Id: '550e8400-e29b-41d4-a716-446655440000',
      num: ' 42.5 ',
      flag: 'no',
      when: '2026-07-04T00:00:00Z',
      extra: 'drop-me',
    });
    assert.equal(ok.num, 42.5);
    assert.equal(ok.flag, false);
    assert.ok(ok.when instanceof Date);
    assert.equal(ok.extra, 'drop-me');

    // validateSync({ whitelist: true }) removes non-whitelisted property in place
    assert.deepEqual(validateSync(ok, { whitelist: true }), []);
    assert.equal('extra' in ok, false);

    // UUIDv7 rejected by @IsUUID('4')
    const badV4 = plainToInstance(EdgeDto, {
      v4Id: '0194f2a8-7c1b-7000-8000-123456789abc',
      num: '   ',
      flag: 'maybe',
      when: 'not-a-date',
    });
    const errs = validateSync(badV4);
    assert.equal(errs.length, 4);
  });

  it('prevents @Exclude() leakage on shared DAG references and cycles in instanceToPlain(), and validates all DAG paths', () => {
    const sharedUser = new SecretHolderDto();
    sharedUser.username = 'alice';
    sharedUser.password = 'super-secret';
    sharedUser.apiSecret = 'sk_live_secret';

    const envelope = { createdBy: sharedUser, updatedBy: sharedUser };
    const plain = instanceToPlain(envelope);
    assert.equal(plain.createdBy.username, 'alice');
    assert.equal(plain.updatedBy.username, 'alice');
    assert.equal('password' in plain.createdBy, false);
    assert.equal('password' in plain.updatedBy, false);
    assert.equal('apiSecret' in plain.createdBy, false);
    assert.equal('apiSecret' in plain.updatedBy, false);

    // True cycles also do not infinite-loop or leak excluded fields
    const cyclic = new SecretHolderDto();
    cyclic.username = 'bob';
    cyclic.password = 'hidden';
    cyclic.self = cyclic;
    const cyclicPlain = instanceToPlain(cyclic);
    assert.equal(cyclicPlain.username, 'bob');
    assert.equal('password' in cyclicPlain, false);
    assert.equal(cyclicPlain.self, cyclicPlain);
    assert.equal('password' in cyclicPlain.self, false);

    // Shared invalid nested DTO in a DAG reports errors for BOTH references
    class PairDto {
      first;
      second;
    }
    ValidateNested()(PairDto.prototype, 'first');
    Type(() => AddressDto)(PairDto.prototype, 'first');
    ValidateNested()(PairDto.prototype, 'second');
    Type(() => AddressDto)(PairDto.prototype, 'second');

    const badAddr = plainToInstance(AddressDto, { street: 'X', city: '' });
    const pair = new PairDto();
    pair.first = badAddr;
    pair.second = badAddr;
    const pairErrs = validateSync(pair);
    assert.equal(pairErrs.length, 2);
    assert.equal(pairErrs[0].property, 'first');
    assert.equal(pairErrs[1].property, 'second');
  });

  it('forwards @IsUrl options & static @Default into classToSchema().partial() and toJsonSchema()', () => {
    class WebhookDto {
      endpoint;
      retries;
      tags;
    }
    IsUrl({ protocols: ['https:'] })(WebhookDto.prototype, 'endpoint');
    Default(3)(WebhookDto.prototype, 'retries');
    IsInt()(WebhookDto.prototype, 'retries');
    Default(['orders'])(WebhookDto.prototype, 'tags');
    IsArray()(WebhookDto.prototype, 'tags');
    IsString({ each: true })(WebhookDto.prototype, 'tags');

    const schema = classToSchema(WebhookDto);
    const partialSchema = schema.partial();

    assert.equal(partialSchema.safeParse({ endpoint: 'https://hooks.example.com' }).ok, true);
    assert.equal(partialSchema.safeParse({ endpoint: 'http://hooks.example.com' }).ok, false);
    assert.equal(partialSchema.safeParse({ endpoint: 'javascript:alert(1)' }).ok, false);

    const js = schema.toJsonSchema();
    assert.equal(js.properties.retries.default, 3);
    assert.deepEqual(js.properties.tags.default, ['orders']);
    assert.equal(schema.describeSchema().fields.retries.default, 3);
  });

  it('honors groups on @IsOptional/@IsNullable, runs bare @Transform in instanceToPlain, handles scientific notation maxDecimalPlaces, and preserves typed @IsNotEmpty', () => {
    // 1. @IsOptional / @IsNullable with groups
    class GroupOptDto {
      nickname;
      bio;
    }
    IsOptional({ groups: ['patch'] })(GroupOptDto.prototype, 'nickname');
    IsString()(GroupOptDto.prototype, 'nickname');
    IsNullable({ groups: ['patch'] })(GroupOptDto.prototype, 'bio');
    IsString()(GroupOptDto.prototype, 'bio');

    const missing = plainToInstance(GroupOptDto, { bio: null });
    assert.equal(validateSync(missing, { groups: ['patch'] }).length, 0);
    assert.equal(validateSync(missing, { groups: ['create'] }).length, 2);
    assert.equal(validateSync(missing).length, 2);

    // 2. Bare @Transform() runs in both plainToInstance() and instanceToPlain()
    class BiTransformDto {
      code;
    }
    Transform(({ value }) => (typeof value === 'string' ? value.toUpperCase() : value))(
      BiTransformDto.prototype,
      'code',
    );
    const bi = new BiTransformDto();
    bi.code = 'abc';
    assert.deepEqual(instanceToPlain(bi), { code: 'ABC' });

    // 3. @IsNumber({ maxDecimalPlaces }) handles scientific notation (1e-7, 1.5e21)
    class SciNumDto {
      amount;
    }
    IsNumber({ maxDecimalPlaces: 2 })(SciNumDto.prototype, 'amount');
    assert.equal(validateSync(plainToInstance(SciNumDto, { amount: 1e-7 })).length, 1);
    assert.equal(validateSync(plainToInstance(SciNumDto, { amount: 1.25e-2 })).length, 1);
    assert.equal(validateSync(plainToInstance(SciNumDto, { amount: 1.5e21 })).length, 0);
    assert.equal(validateSync(plainToInstance(SciNumDto, { amount: 12.34 })).length, 0);

    // 4. @IsNotEmpty() does not misclassify non-string typed properties in classToSchema()
    class TypedNotEmptyDto {
      qty;
      enabled;
    }
    IsNotEmpty()(TypedNotEmptyDto.prototype, 'qty');
    IsNumber()(TypedNotEmptyDto.prototype, 'qty');
    IsNotEmpty()(TypedNotEmptyDto.prototype, 'enabled');
    IsBoolean()(TypedNotEmptyDto.prototype, 'enabled');

    const typedJs = classToSchema(TypedNotEmptyDto).toJsonSchema();
    assert.equal(typedJs.properties.qty.type, 'number');
    assert.equal(typedJs.properties.enabled.type, 'boolean');
  });

  it('fails closed past depth 64 in findNestedForbiddenKey and propagates strict/whitelist to pre-instantiated nested DTOs', () => {
    const schema = classToSchema(CreateOrderDto);

    // Build a payload nested 66 levels deep with __proto__ at the bottom
    let deep = JSON.parse('{"__proto__":{"polluted":true}}');
    for (let i = 0; i < 66; i++) {
      deep = { nested: deep };
    }
    const deepRes = schema.safeParse(validOrderPayload({ metadata: deep }));
    assert.equal(deepRes.ok, false);
    assert.equal(deepRes.issues[0].code, 'max_depth');

    // Pre-instantiated nested DTO with extraneous property must be caught by .strict() and stripped by .strip()
    const preAddr = plainToInstance(AddressDto, { street: '123 Main St', city: 'Berlin' });
    preAddr.injectedExtra = 'boom';

    const strictRes = schema.strict().safeParse(validOrderPayload({ shippingAddress: preAddr }));
    assert.equal(strictRes.ok, false);
    assert.ok(
      strictRes.issues.some((i) => i.code === 'whitelistValidation' && i.path.join('.') === 'shippingAddress.injectedExtra'),
      `expected nested whitelistValidation issue, got ${JSON.stringify(strictRes.issues)}`,
    );

    const preAddr2 = plainToInstance(AddressDto, { street: '123 Main St', city: 'Berlin' });
    preAddr2.injectedExtra = 'strip-me';
    const stripped = schema.strip().parse(validOrderPayload({ shippingAddress: preAddr2 }));
    assert.equal('injectedExtra' in stripped.shippingAddress, false);
  });

  it('guards deeply nested arrays in plainToInstance() and preserves DTO behavior across classToSchema().partial/pick/omit/extend/merge', () => {
    // 1. Deeply nested array triggers SchemaValidationError (max_depth) instead of RangeError stack overflow
    class NestedArrDto {
      matrix;
    }
    Type(() => AddressDto)(NestedArrDto.prototype, 'matrix');
    let deepArr = { street: 'Main', city: 'Berlin' };
    for (let i = 0; i < 100; i++) {
      deepArr = [deepArr];
    }
    assert.throws(
      () => plainToInstance(NestedArrDto, { matrix: deepArr }),
      (err) => err instanceof SchemaValidationError && err.issues[0]?.code === 'max_depth',
    );

    // 2. ClassObjectSchema.partial/pick/omit/extend/merge preserve @Trim, @IsUUID('4'), and instanceof
    class ItemDto {
      id;
      title;
      note;
    }
    IsUUID('4')(ItemDto.prototype, 'id');
    Trim()(ItemDto.prototype, 'title');
    IsString()(ItemDto.prototype, 'title');
    MinLength(2)(ItemDto.prototype, 'title');
    IsOptional()(ItemDto.prototype, 'note');
    IsString()(ItemDto.prototype, 'note');

    const base = classToSchema(ItemDto);
    const partial = base.partial();
    const pOk = partial.parse({ title: '  hi  ' });
    assert.ok(pOk instanceof ItemDto);
    assert.equal(pOk.title, 'hi');
    // UUIDv7 rejected by @IsUUID('4') even on partial()
    assert.equal(partial.safeParse({ id: '0194f2a8-7c1b-7000-8000-123456789abc' }).ok, false);

    const picked = base.pick(['title']);
    const pickedRes = picked.parse({ title: '  ok  ' });
    assert.ok(pickedRes instanceof ItemDto);
    assert.equal(pickedRes.title, 'ok');

    const omitted = base.omit(['id']);
    const omittedRes = omitted.parse({ title: '  yes  ' });
    assert.ok(omittedRes instanceof ItemDto);
    assert.equal(omittedRes.title, 'yes');

    const extended = base.extend({ extraFlag: s.boolean() });
    const extRes = extended.parse({
      id: '550e8400-e29b-41d4-a716-446655440000',
      title: '  trimmed  ',
      extraFlag: true,
    });
    assert.ok(extRes instanceof ItemDto);
    assert.equal(extRes.title, 'trimmed');
    assert.equal(extRes.extraFlag, true);
  });

  it('preserves nested DTO hydration and validation across ClassObjectSchema.pick/omit/extend/merge/partial', () => {
    const orderSchema = classToSchema(CreateOrderDto);

    // 1. .pick(['shippingAddress']) must NOT erase AddressDto fields or bypass AddressDto validation
    const pickedAddr = orderSchema.pick(['shippingAddress']);
    const pickedOk = pickedAddr.parse({
      shippingAddress: { street: '  123 Main St  ', city: 'Berlin', zip: '10115' },
    });
    assert.ok(pickedOk instanceof CreateOrderDto);
    assert.ok(pickedOk.shippingAddress instanceof AddressDto);
    assert.equal(pickedOk.shippingAddress.street, '123 Main St');
    assert.equal(pickedOk.shippingAddress.city, 'Berlin');
    assert.equal(pickedOk.shippingAddress.zip, '10115');

    const pickedBad = pickedAddr.safeParse({
      shippingAddress: { street: 'X', city: '' },
    });
    assert.equal(pickedBad.ok, false);
    assert.ok(pickedBad.issues.some((i) => i.path.join('.') === 'shippingAddress.street'));
    assert.ok(pickedBad.issues.some((i) => i.path.join('.') === 'shippingAddress.city'));

    // .pick(['shippingAddress']).strict() accepts AddressDto fields and rejects unknown fields on root or AddressDto
    assert.equal(
      pickedAddr.strict().safeParse({ shippingAddress: { street: '123 Main St', city: 'Berlin' } }).ok,
      true,
    );
    assert.equal(
      pickedAddr.strict().safeParse({
        email: 'buyer@example.com',
        shippingAddress: { street: '123 Main St', city: 'Berlin' },
      }).ok,
      false,
    );
    assert.equal(
      pickedAddr.strict().safeParse({ shippingAddress: { street: '123 Main St', city: 'Berlin', rogue: 1 } }).ok,
      false,
    );

    // 2. .omit(['email']) preserves nested items & shippingAddress validation
    const omitted = orderSchema.omit(['email']);
    const omittedBad = omitted.safeParse({
      customerName: 'Acme Corp',
      shippingAddress: { street: '123 Main St', city: 'Berlin' },
      items: [{ sku: 'BAD', quantity: -1, unitPrice: 10 }],
    });
    assert.equal(omittedBad.ok, false);
    assert.ok(omittedBad.issues.some((i) => i.path.join('.') === 'items.0.sku'));

    // 3. .extend()/.merge() extraKeys do NOT leak into nested DTO strict validation
    const extendedStrict = orderSchema.extend({ extraRoot: s.string() }).strict();
    const leakedExtra = extendedStrict.safeParse(
      validOrderPayload({
        extraRoot: 'ok',
        shippingAddress: { street: '123 Main St', city: 'Berlin', extraRoot: 'should-fail' },
      }),
    );
    assert.equal(leakedExtra.ok, false);
    assert.ok(leakedExtra.issues.some((i) => i.path.join('.') === 'shippingAddress.extraRoot'));

    // 4. .partial() is shallow — nested DTOs still enforce required fields & constraints, while omitted root @Default is skipped
    const partialOrder = orderSchema.partial();
    const partialOk = partialOrder.parse({ customerName: '  Acme Corp  ' });
    assert.equal(partialOk.customerName, 'Acme Corp');
    assert.equal(partialOk.status, undefined, 'partial() must skip @Default for omitted root properties');
    assert.equal(partialOk.currency, undefined, 'partial() must skip @Default for omitted root properties');
    assert.equal(partialOk.tags, undefined, 'partial() must skip @Default for omitted root properties');

    const partialBadNested = partialOrder.safeParse({
      shippingAddress: { street: '123 Main St' }, // missing required city!
    });
    assert.equal(partialBadNested.ok, false);
    assert.ok(partialBadNested.issues.some((i) => i.path.join('.') === 'shippingAddress.city'));
  });

  it('detects own __proto__/constructor/prototype on nested plain objects in validateSync/validate/validateOrReject and strips non-whitelisted nested keys', async () => {
    const order = plainToInstance(CreateOrderDto, validOrderPayload());
    order.shippingAddress = JSON.parse('{"street":"123 Main St","city":"Berlin","__proto__":{"polluted":true}}');

    const errs = validateSync(order);
    const addrErr = errs.find((e) => e.property === 'shippingAddress');
    assert.ok(addrErr);
    assert.ok(addrErr.children.some((c) => c.property === '__proto__' && c.constraints.forbidden_key));

    const asyncErrs = await validate(order);
    assert.ok(asyncErrs.some((e) => e.property === 'shippingAddress'));

    await assert.rejects(
      () => validateOrReject(order),
      (err) =>
        err instanceof SchemaValidationError &&
        err.issues.some((i) => i.path.join('.') === 'shippingAddress.__proto__' && i.code === 'forbidden_key'),
    );

    // Array element nested plain object with own constructor/prototype/__proto__
    const orderArr = plainToInstance(CreateOrderDto, validOrderPayload());
    orderArr.items = [
      JSON.parse('{"sku":"AB-1001","quantity":2,"unitPrice":10,"constructor":{"bad":1}}'),
    ];
    await assert.rejects(
      () => validateOrReject(orderArr),
      (err) =>
        err instanceof SchemaValidationError &&
        err.issues.some((i) => i.path.join('.') === 'items.0.constructor' && i.code === 'forbidden_key'),
    );

    // whitelist: true (without forbidNonWhitelisted) strips extraneous keys on nested plain objects in place
    const orderWhite = plainToInstance(CreateOrderDto, validOrderPayload());
    orderWhite.shippingAddress = { street: '123 Main St', city: 'Berlin', rogueAddr: 'drop' };
    orderWhite.items = [{ sku: 'AB-1001', quantity: 2, unitPrice: 10, rogueItem: 'drop' }];
    assert.deepEqual(validateSync(orderWhite, { whitelist: true }), []);
    assert.equal('rogueAddr' in orderWhite.shippingAddress, false);
    assert.equal('rogueItem' in orderWhite.items[0], false);
  });

  it('supports selective ClassObjectSchema.partial(keysOrMask), ClassObjectSchema.required(keysOrMask), @IsUrl hardening, and s.intersection() with ClassObjectSchema', () => {
    class ProfileDto {
      id;
      handle;
      bio;
      role;
      website;
    }
    IsUUID('4')(ProfileDto.prototype, 'id');
    Trim()(ProfileDto.prototype, 'handle');
    IsString()(ProfileDto.prototype, 'handle');
    MinLength(3)(ProfileDto.prototype, 'handle');
    IsOptional()(ProfileDto.prototype, 'bio');
    IsNullable()(ProfileDto.prototype, 'bio');
    IsString()(ProfileDto.prototype, 'bio');
    Default('member')(ProfileDto.prototype, 'role');
    IsString()(ProfileDto.prototype, 'role');
    IsOptional()(ProfileDto.prototype, 'website');
    IsUrl({ require_tld: true, require_protocol: false })(ProfileDto.prototype, 'website');

    const base = classToSchema(ProfileDto);

    // Selective partial(['id', 'role']) keeps handle required and skips @Default on omitted role
    const partialSubset = base.partial(['id', 'role']);
    assert.ok(partialSubset instanceof ClassObjectSchema);
    assert.equal(partialSubset.safeParse({}).ok, false);
    const partialRes = partialSubset.parse({ handle: '  alice  ' });
    assert.ok(partialRes instanceof ProfileDto);
    assert.equal(partialRes.handle, 'alice');
    assert.equal(partialRes.role, undefined);

    // Selective partial with mask
    const partialMask = base.partial({ id: true });
    const maskRes = partialMask.parse({ handle: '  bob  ' });
    assert.equal(maskRes.handle, 'bob');
    assert.equal(maskRes.role, 'member');

    // ClassObjectSchema.required() preserves ClassObjectSchema, transforms, and enforces @IsOptional fields
    const reqAll = base.partial().required();
    assert.ok(reqAll instanceof ClassObjectSchema);
    assert.equal(
      reqAll.safeParse({ id: '550e8400-e29b-41d4-a716-446655440000', handle: 'alice', website: 'example.com' }).ok,
      false,
      'required() must reject missing @IsOptional() bio',
    );
    const reqOk = reqAll.parse({
      id: '550e8400-e29b-41d4-a716-446655440000',
      handle: '  alice  ',
      bio: null, // @IsNullable still allows null
      website: 'example.com/profile',
    });
    assert.ok(reqOk instanceof ProfileDto);
    assert.equal(reqOk.handle, 'alice');
    assert.equal(reqOk.bio, null);
    assert.equal(reqOk.role, 'member');

    // Selective required(['bio']) on partial()
    const reqBioOnly = base.partial().required(['bio']);
    assert.equal(reqBioOnly.safeParse({}).ok, false);
    assert.equal(reqBioOnly.safeParse({ bio: 'hi' }).ok, true);

    // @IsUrl hardening (require_protocol: false, require_tld: true, reject controls/unsafe schemes)
    assert.equal(base.partial().safeParse({ website: 'example.com/docs' }).ok, true);
    assert.equal(base.partial().safeParse({ website: 'localhost.' }).ok, false);
    assert.equal(base.partial().safeParse({ website: 'javascript:alert(1)' }).ok, false);
    assert.equal(base.partial().safeParse({ website: 'https://example.com/\tbad' }).ok, false);

    // s.intersection() merges ClassObjectSchema with plain ObjectSchema & another ClassObjectSchema
    const addrSchema = classToSchema(AddressDto);
    const intersected = s.intersection(addrSchema, s.object({ country: s.string().length(2) }));
    const interRes = intersected.parse({ street: '  123 Main St  ', city: 'Berlin', zip: '10115', country: 'DE' });
    assert.deepEqual(interRes, { street: '123 Main St', city: 'Berlin', zip: '10115', country: 'DE' });

    const bothClasses = s.intersection(
      classToSchema(AddressDto),
      classToSchema(ProfileDto).pick(['handle']),
    );
    const bothRes = bothClasses.parse({ street: ' 123 Main St ', city: 'Berlin', handle: '  alice  ' });
    assert.equal(bothRes.street, '123 Main St');
    assert.equal(bothRes.city, 'Berlin');
    assert.equal(bothRes.handle, 'alice');
  });

  it('[H-8] strips/rejects nested forbidden keys in plainToInstance & validateSync, enforces forbidNonWhitelisted on @Exclude() nested DTOs, and resists forged own constructor', async () => {
    // 1. Direct plainToInstance strips nested __proto__/constructor/prototype in @IsObject() & untyped arrays/objects by default
    const poisonedMeta = JSON.parse('{"nested":{"__proto__":{"polluted":true},"ok":1},"arr":[{"constructor":{"bad":1},"x":2}]}');
    const dto = plainToInstance(CreateOrderDto, validOrderPayload({ metadata: poisonedMeta }));
    assert.equal(({}).polluted, undefined);
    assert.equal(Object.prototype.hasOwnProperty.call(dto.metadata.nested, '__proto__'), false);
    assert.equal(dto.metadata.nested.ok, 1);
    assert.equal(Object.prototype.hasOwnProperty.call(dto.metadata.arr[0], 'constructor'), false);
    assert.equal(dto.metadata.arr[0].x, 2);

    // Direct plainToInstance with forbidNonWhitelisted: true throws forbidden_key with exact nested path
    assert.throws(
      () =>
        plainToInstance(
          CreateOrderDto,
          validOrderPayload({ metadata: JSON.parse('{"deep":{"__proto__":{"p":1}}}') }),
          { forbidNonWhitelisted: true },
        ),
      (err) =>
        err instanceof SchemaValidationError &&
        err.issues.some((i) => i.code === 'forbidden_key' && i.path.join('.') === 'metadata.deep.__proto__'),
    );

    // 2. Direct validateSync / validateOrReject reports forbidden_key on nested plain objects/arrays (e.g. @IsObject() / @IsArray())
    const directOrder = plainToInstance(CreateOrderDto, validOrderPayload());
    directOrder.metadata = JSON.parse('{"nested":{"__proto__":{"p":1}}}');
    directOrder.tags = [JSON.parse('{"prototype":{"p":1}}')];
    await assert.rejects(
      () => validateOrReject(directOrder),
      (err) => {
        assert.ok(err instanceof SchemaValidationError);
        assert.ok(
          err.issues.some((i) => i.code === 'forbidden_key' && i.path.join('.') === 'metadata.nested.__proto__'),
          `expected metadata.nested.__proto__, got ${JSON.stringify(err.issues)}`,
        );
        assert.ok(
          err.issues.some((i) => i.code === 'forbidden_key' && i.path.join('.') === 'tags.0.prototype'),
          `expected tags.0.prototype, got ${JSON.stringify(err.issues)}`,
        );
        return true;
      },
    );

    // 3. forbidNonWhitelisted: true is NOT bypassed on @ValidateNested() when child DTO has class-level @Exclude()
    class EnvelopeDto {
      user;
      users;
    }
    ValidateNested()(EnvelopeDto.prototype, 'user');
    Type(() => PublicUserDto)(EnvelopeDto.prototype, 'user');
    IsOptional()(EnvelopeDto.prototype, 'users');
    ValidateNested({ each: true })(EnvelopeDto.prototype, 'users');
    Type(() => PublicUserDto)(EnvelopeDto.prototype, 'users');

    const env = new EnvelopeDto();
    env.user = {
      id: '550e8400-e29b-41d4-a716-446655440000',
      user_email: 'alice@example.com',
      rogueKey: 'injected',
      passwordHash: 'should-not-pass',
    };
    env.users = [
      {
        id: '550e8400-e29b-41d4-a716-446655440000',
        user_email: 'bob@example.com',
        extraItemKey: 123,
      },
    ];

    const envErrs = validateSync(env, { forbidNonWhitelisted: true });
    const userErr = envErrs.find((e) => e.property === 'user');
    assert.ok(userErr, 'expected nested user whitelist errors');
    assert.ok(userErr.children.some((c) => c.property === 'rogueKey' && c.constraints.whitelistValidation));
    assert.ok(userErr.children.some((c) => c.property === 'passwordHash' && c.constraints.whitelistValidation));

    const usersErr = envErrs.find((e) => e.property === 'users');
    assert.ok(usersErr, 'expected nested users whitelist errors');
    assert.ok(
      usersErr.children[0]?.children.some((c) => c.property === 'extraItemKey' && c.constraints.whitelistValidation),
    );

    // Valid nested @Exclude() DTO with @Expose({ name: 'user_email' }) passes forbidNonWhitelisted: true
    const cleanEnv = new EnvelopeDto();
    cleanEnv.user = { id: '550e8400-e29b-41d4-a716-446655440000', user_email: 'alice@example.com' };
    assert.deepEqual(validateSync(cleanEnv, { forbidNonWhitelisted: true }), []);

    // 4. Forged own `constructor` property cannot hijack DTO metadata in instanceToPlain() or validateSync()
    const secret = new SecretHolderDto();
    secret.username = 'alice';
    secret.password = 'top-secret';
    secret.apiSecret = 'sk_live_secret';
    Object.defineProperty(secret, 'constructor', { value: Object, enumerable: true, configurable: true });

    const serialized = instanceToPlain(secret);
    assert.equal(serialized.username, 'alice');
    assert.equal('password' in serialized, false, 'forged own constructor must not leak @Exclude() password');
    assert.equal('apiSecret' in serialized, false, 'forged own constructor must not leak @Exclude(toPlainOnly) apiSecret');
    assert.equal(Object.prototype.hasOwnProperty.call(serialized, 'constructor'), false);

    // validateSync still resolves SecretHolderDto via Object.getPrototypeOf() AND reports forbidden_key for constructor
    const badSecret = new SecretHolderDto();
    badSecret.username = 12345;
    Object.defineProperty(badSecret, 'constructor', { value: Object, enumerable: true, configurable: true });
    const forgedErrs = validateSync(badSecret);
    assert.ok(forgedErrs.some((e) => e.property === 'constructor' && e.constraints.forbidden_key));
    assert.ok(forgedErrs.some((e) => e.property === 'username' && e.constraints.isString));
  });

  it('[M-13] respects @Exclude in classToSchema/validateSync/forbidNonWhitelisted, subclass @IsOptional override, @Expose aliases in pick/omit/partial, and strict @IsUUID versions', () => {
    // 1. @Exclude() respected in classToSchema shape/toJsonSchema, allowedKeys, and validateSync
    const pubSchema = classToSchema(PublicUserDto);
    assert.deepEqual(Object.keys(pubSchema.shape).sort(), ['email', 'id']);
    const pubJs = pubSchema.toJsonSchema();
    assert.equal('passwordHash' in pubJs.properties, false);
    assert.equal('role' in pubJs.properties, false);
    assert.deepEqual([...pubJs.required].sort(), ['email', 'id']);

    // Parsing valid PublicUserDto succeeds without supplying excluded passwordHash or group-only role
    const pubParsed = pubSchema.parse({
      id: '550e8400-e29b-41d4-a716-446655440000',
      user_email: '  Alice@Example.com ',
    });
    assert.ok(pubParsed instanceof PublicUserDto);
    assert.equal(pubParsed.email, 'alice@example.com');
    assert.equal(pubParsed.passwordHash, undefined);

    // Strict mode rejects excluded fields (`passwordHash`, `role` outside admin group)
    assert.equal(
      pubSchema.strict().safeParse({
        id: '550e8400-e29b-41d4-a716-446655440000',
        user_email: 'alice@example.com',
        passwordHash: 'evil',
      }).ok,
      false,
    );

    // With groups: ['admin'], role is included in shape/toJsonSchema while passwordHash stays excluded
    const pubAdminSchema = classToSchema(PublicUserDto, { groups: ['admin'] });
    assert.deepEqual(Object.keys(pubAdminSchema.shape).sort(), ['email', 'id', 'role']);

    // Property-level @Exclude() on SecretHolderDto excluded from shape & validateSync, while toPlainOnly stays included
    const secretSchema = classToSchema(SecretHolderDto);
    assert.equal('password' in secretSchema.shape, false);
    assert.equal('apiSecret' in secretSchema.shape, true);
    const secretParsed = secretSchema.parse({ username: 'alice', apiSecret: 'sk_123' });
    assert.equal(secretParsed.username, 'alice');
    assert.equal(secretParsed.apiSecret, 'sk_123');
    assert.equal(secretSchema.strict().safeParse({ username: 'alice', password: 'raw' }).ok, false);

    // 2. Unconditional subclass @IsOptional() clears inherited parent @IsDefined()
    class ParentDefinedDto {
      code;
    }
    IsDefined()(ParentDefinedDto.prototype, 'code');
    IsString()(ParentDefinedDto.prototype, 'code');

    class ChildOptionalDto extends ParentDefinedDto {}
    IsOptional()(ChildOptionalDto.prototype, 'code');

    assert.equal(validateSync(plainToInstance(ParentDefinedDto, {})).length, 1);
    assert.deepEqual(validateSync(plainToInstance(ChildOptionalDto, {})), []);
    assert.equal(classToSchema(ChildOptionalDto).safeParse({}).ok, true);
    assert.equal(classToSchema(ChildOptionalDto).toJsonSchema().required?.includes('code') ?? false, false);
    // Parent metadata untouched
    assert.equal(classToSchema(ParentDefinedDto).safeParse({}).ok, false);

    // 3. ClassObjectSchema.pick()/omit()/partial()/required() resolve @Expose({ name }) aliases in this.shape
    const pickedByAlias = pubSchema.pick(['user_email']);
    assert.deepEqual(Object.keys(pickedByAlias.shape), ['email']);
    assert.deepEqual(Object.keys(pickedByAlias.toJsonSchema().properties), ['email']);
    assert.equal(pickedByAlias.parse({ user_email: 'a@b.com' }).email, 'a@b.com');

    const omittedByAlias = pubSchema.omit(['user_email']);
    assert.deepEqual(Object.keys(omittedByAlias.shape), ['id']);
    assert.equal('email' in omittedByAlias.toJsonSchema().properties, false);

    const partialByAlias = pubSchema.partial(['user_email']);
    assert.equal(partialByAlias.shape.email.isOptional(), true);
    assert.equal(partialByAlias.shape.id.isOptional(), false);
    assert.equal(partialByAlias.toJsonSchema().required.includes('email'), false);
    assert.equal(partialByAlias.required(['user_email']).shape.email.isOptional(), false);

    // 4. @IsUUID supports versions '1'..'8' & 'all' and throws RangeError on invalid versions
    class UuidVersionsDto {
      v1;
      v6;
      v8;
    }
    IsUUID('1')(UuidVersionsDto.prototype, 'v1');
    IsUUID(6)(UuidVersionsDto.prototype, 'v6');
    IsUUID('8')(UuidVersionsDto.prototype, 'v8');
    assert.deepEqual(
      validateSync(
        plainToInstance(UuidVersionsDto, {
          v1: '6ba7b810-9dad-11d1-80b4-00c04fd430c8',
          v6: '1ec9414c-232a-6b00-b3c8-9f6bdeced846',
          v8: '320c3d4d-cc00-875b-8ec9-32d5f69181c0',
        }),
      ),
      [],
    );
    assert.equal(
      validateSync(
        plainToInstance(UuidVersionsDto, {
          v1: '550e8400-e29b-41d4-a716-446655440000', // v4, not v1
          v6: '550e8400-e29b-41d4-a716-446655440000',
          v8: '550e8400-e29b-41d4-a716-446655440000',
        }),
      ).length,
      3,
    );
    assert.throws(() => IsUUID('9'), RangeError);
    assert.throws(() => IsUUID('v4'), RangeError);

    // 5. @IsUrl rejects IPv4/IPv6 under require_tld: true and enforces protocols under require_protocol: false
    class StrictUrlDto {
      host;
      httpsOnly;
    }
    IsOptional()(StrictUrlDto.prototype, 'host');
    IsUrl({ require_tld: true })(StrictUrlDto.prototype, 'host');
    IsOptional()(StrictUrlDto.prototype, 'httpsOnly');
    IsUrl({ protocols: ['https'], require_protocol: false })(StrictUrlDto.prototype, 'httpsOnly');

    assert.equal(validateSync(plainToInstance(StrictUrlDto, { host: 'https://169.254.169.254/latest' })).length, 1);
    assert.equal(validateSync(plainToInstance(StrictUrlDto, { host: 'https://[::1]/admin' })).length, 1);
    assert.equal(validateSync(plainToInstance(StrictUrlDto, { host: 'https://example.xn--p1ai/' })).length, 0);
    assert.equal(validateSync(plainToInstance(StrictUrlDto, { httpsOnly: 'example.com' })).length, 0);
    assert.equal(validateSync(plainToInstance(StrictUrlDto, { httpsOnly: 'http://example.com' })).length, 1);
    assert.equal(validateSync(plainToInstance(StrictUrlDto, { httpsOnly: 'https://example.com' })).length, 0);
  });

  it('[H-6][M-6][M-10] preserves nested DTO initializers/excluded defaults in strict & strip modes, prevents diamond-DAG blowup, and honors grouped subclass @IsOptional overrides', () => {
    // 1. [H-6] Nested @ValidateNested() + @Type() DTOs preserve class field initializers and @Exclude()d defaults
    class NestedChildDto {
      name;
      internalFlag = true;
      secret = 'server-default';
    }
    IsString()(NestedChildDto.prototype, 'name');
    Exclude()(NestedChildDto.prototype, 'secret');

    class NestedParentDto {
      child;
      items;
      rootFlag = 42;
    }
    ValidateNested()(NestedParentDto.prototype, 'child');
    Type(() => NestedChildDto)(NestedParentDto.prototype, 'child');
    ValidateNested({ each: true })(NestedParentDto.prototype, 'items');
    Type(() => NestedChildDto)(NestedParentDto.prototype, 'items');

    const payload = { child: { name: 'Alice' }, items: [{ name: 'Bob' }] };

    // .strict() accepts valid nested payload AND preserves internalFlag & @Exclude() secret defaults
    const strictSchema = classToSchema(NestedParentDto).strict();
    const strictParsed = strictSchema.parse(payload);
    assert.ok(strictParsed instanceof NestedParentDto);
    assert.ok(strictParsed.child instanceof NestedChildDto);
    assert.equal(strictParsed.child.name, 'Alice');
    assert.equal(strictParsed.child.internalFlag, true);
    assert.equal(strictParsed.child.secret, 'server-default');
    assert.equal(strictParsed.items[0].name, 'Bob');
    assert.equal(strictParsed.items[0].internalFlag, true);
    assert.equal(strictParsed.items[0].secret, 'server-default');
    assert.equal(strictParsed.rootFlag, 42);

    // .strip() ALSO preserves internalFlag & @Exclude() secret defaults while stripping unknown/forged keys
    const stripSchema = classToSchema(NestedParentDto).strip();
    const stripParsed = stripSchema.parse({
      child: { name: 'Alice', evil: 1, secret: 'forged' },
      items: [{ name: 'Bob', extra: 2, secret: 'forged' }],
    });
    assert.equal(stripParsed.child.internalFlag, true);
    assert.equal(stripParsed.child.secret, 'server-default');
    assert.equal('evil' in stripParsed.child, false);
    assert.equal(stripParsed.items[0].internalFlag, true);
    assert.equal(stripParsed.items[0].secret, 'server-default');
    assert.equal('extra' in stripParsed.items[0], false);

    // .strict() MUST STILL reject unknown/excluded keys in plain input
    assert.equal(
      strictSchema.safeParse({ child: { name: 'Alice', evil: 1 }, items: [{ name: 'Bob' }] }).ok,
      false,
    );
    assert.equal(
      strictSchema.safeParse({ child: { name: 'Alice', secret: 'forged' }, items: [{ name: 'Bob' }] }).ok,
      false,
    );

    // Pre-instantiated caller-supplied nested DTO with extraneous property MUST STILL be rejected in .strict()
    const preBuiltChild = new NestedChildDto();
    preBuiltChild.name = 'Alice';
    preBuiltChild.evilInjected = 'boom';
    assert.equal(
      strictSchema.safeParse({ child: preBuiltChild, items: [{ name: 'Bob' }] }).ok,
      false,
    );

    // 2. [M-6] Diamond-DAG shared-reference graphs run in linear time without O(2^d) hang
    class DagHolderDto {
      data;
    }
    IsObject()(DagHolderDto.prototype, 'data');

    let dagLeaf = { ok: 1 };
    let dagNode = dagLeaf;
    for (let i = 0; i < 24; i += 1) {
      dagNode = { a: dagNode, b: dagNode };
    }
    const dagSchema = classToSchema(DagHolderDto);

    const t0 = performance.now();
    const dagRes = dagSchema.safeParse({ data: dagNode });
    const parseMs = performance.now() - t0;
    assert.equal(dagRes.ok, true);
    assert.ok(parseMs < 250, `Expected linear-time DAG parse (<250ms), took ${parseMs.toFixed(1)}ms`);

    const holderInst = new DagHolderDto();
    holderInst.data = dagNode;
    const t1 = performance.now();
    const valErrs = validateSync(holderInst);
    const valMs = performance.now() - t1;
    assert.deepEqual(valErrs, []);
    assert.ok(valMs < 250, `Expected linear-time DAG validateSync (<250ms), took ${valMs.toFixed(1)}ms`);

    // Nested @ValidateNested() DTO diamond DAG (both pre-instantiated DTOs and plain nested objects)
    class DagNodeDto {
      a;
      b;
    }
    IsOptional()(DagNodeDto.prototype, 'a');
    ValidateNested()(DagNodeDto.prototype, 'a');
    Type(() => DagNodeDto)(DagNodeDto.prototype, 'a');
    IsOptional()(DagNodeDto.prototype, 'b');
    ValidateNested()(DagNodeDto.prototype, 'b');
    Type(() => DagNodeDto)(DagNodeDto.prototype, 'b');

    let dtoDag = new DagNodeDto();
    for (let i = 0; i < 24; i += 1) {
      const next = new DagNodeDto();
      next.a = dtoDag;
      next.b = dtoDag;
      dtoDag = next;
    }
    const tDto = performance.now();
    assert.deepEqual(validateSync(dtoDag), []);
    const dtoValMs = performance.now() - tDto;
    assert.ok(dtoValMs < 250, `Expected linear-time nested DTO DAG validateSync (<250ms), took ${dtoValMs.toFixed(1)}ms`);

    let plainDtoDag = {};
    for (let i = 0; i < 24; i += 1) {
      plainDtoDag = { a: plainDtoDag, b: plainDtoDag };
    }
    const plainHolder = new DagNodeDto();
    plainHolder.a = plainDtoDag;
    plainHolder.b = plainDtoDag;
    const tPlainDto = performance.now();
    assert.deepEqual(validateSync(plainHolder), []);
    const plainDtoMs = performance.now() - tPlainDto;
    assert.ok(plainDtoMs < 250, `Expected linear-time plain nested DTO DAG validateSync (<250ms), took ${plainDtoMs.toFixed(1)}ms`);

    // Diamond DAG containing a forbidden key at leaf must still be caught quickly
    const evilLeaf = Object.defineProperty({}, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
    });
    let evilDag = evilLeaf;
    for (let i = 0; i < 24; i += 1) {
      evilDag = { a: evilDag, b: evilDag };
    }
    const evilRes = dagSchema.safeParse({ data: evilDag });
    assert.equal(evilRes.ok, false);
    assert.equal(evilRes.issues[0].code, 'forbidden_key');

    // Asymmetric diamond DAG exceeding MAX_NESTING_DEPTH on deeper branch must be caught in linear time
    let asymDag = { ok: 1 };
    for (let i = 0; i < 35; i += 1) {
      asymDag = { a: asymDag, b: { wrap: asymDag } };
    }
    const t2 = performance.now();
    const asymRes = dagSchema.safeParse({ data: asymDag });
    const asymMs = performance.now() - t2;
    assert.equal(asymRes.ok, false);
    assert.equal(asymRes.issues[0].code, 'max_depth');
    assert.ok(asymMs < 250, `Expected linear-time asymmetric DAG max_depth (<250ms), took ${asymMs.toFixed(1)}ms`);

    // instanceToPlain on a deep diamond DAG fails closed cleanly within node budget instead of hanging/OOMing
    const t3 = performance.now();
    assert.throws(
      () => instanceToPlain(holderInst),
      (err) => err instanceof SchemaValidationError && err.issues[0]?.code === 'max_complexity',
    );
    const plainMs = performance.now() - t3;
    assert.ok(plainMs < 500, `Expected bounded instanceToPlain on DAG (<500ms), took ${plainMs.toFixed(1)}ms`);

    // 3. [M-10] Grouped subclass @IsOptional({ groups }) overrides inherited @IsDefined() / @IsDefined({ groups })
    class BaseRequiredDto {
      title;
      category;
    }
    IsDefined()(BaseRequiredDto.prototype, 'title');
    IsString()(BaseRequiredDto.prototype, 'title');
    IsDefined({ groups: ['patch', 'create'] })(BaseRequiredDto.prototype, 'category');
    IsString({ groups: ['patch', 'create'] })(BaseRequiredDto.prototype, 'category');

    class GroupedPatchDto extends BaseRequiredDto {}
    IsOptional({ groups: ['patch'] })(GroupedPatchDto.prototype, 'title');
    IsOptional({ groups: ['patch'] })(GroupedPatchDto.prototype, 'category');

    class ReRequiredPatchDto extends GroupedPatchDto {}
    IsDefined({ groups: ['patch'] })(ReRequiredPatchDto.prototype, 'title');

    // In 'patch' group, subclass @IsOptional({ groups: ['patch'] }) suppresses parent @IsDefined
    assert.deepEqual(validateSync(plainToInstance(GroupedPatchDto, {}), { groups: ['patch'] }), []);
    assert.equal(classToSchema(GroupedPatchDto, { groups: ['patch'] }).safeParse({}).ok, true);
    assert.equal(
      classToSchema(GroupedPatchDto, { groups: ['patch'] }).toJsonSchema().required?.includes('title') ?? false,
      false,
    );
    // Provided invalid type still fails @IsString in 'patch' group
    assert.equal(validateSync(plainToInstance(GroupedPatchDto, { title: 123 }), { groups: ['patch'] }).length, 1);

    // Outside 'patch' group (default or 'create'), inherited @IsDefined remains enforced
    assert.equal(validateSync(plainToInstance(GroupedPatchDto, {})).length, 1); // title required
    assert.equal(validateSync(plainToInstance(GroupedPatchDto, {}), { groups: ['create'] }).length, 2); // title + category required

    // Grandchild re-declaring @IsDefined({ groups: ['patch'] }) re-enforces title in 'patch' group
    assert.equal(validateSync(plainToInstance(ReRequiredPatchDto, {}), { groups: ['patch'] }).length, 1);

    // Parent metadata must remain untouched
    assert.equal(validateSync(plainToInstance(BaseRequiredDto, {}), { groups: ['patch'] }).length, 2);
  });

  it('[M-5][M-6][L-3] enforces scan/array complexity budgets, tracks plain-object cycles under @ValidateNested/@Type, and preserves omitted/picked keys in passthrough()', async () => {
    // 1. [M-5] Part A: cyclic diamond DAG in scanNestedForbiddenKey (plainToInstance & classToSchema.safeParse)
    class AnyHolderDto {
      data;
    }
    IsOptional()(AnyHolderDto.prototype, 'data');

    const depth = 20;
    const nodes = Array.from({ length: depth + 1 }, () => ({}));
    for (let i = 0; i < depth; i += 1) {
      nodes[i].a = nodes[i + 1];
      nodes[i].b = nodes[i + 1];
    }
    // Back-edge forces minLowlink < depth so cleanMemo is disabled on every node
    nodes[depth].back = nodes[0];

    const tScan1 = performance.now();
    assert.throws(
      () => plainToInstance(AnyHolderDto, { data: nodes[0] }),
      (err) => err instanceof SchemaValidationError && err.issues[0]?.code === 'max_complexity',
      'plainToInstance must bound cyclic diamond traversal with max_complexity',
    );
    const scanMs1 = performance.now() - tScan1;
    assert.ok(scanMs1 < 500, `Expected bounded plainToInstance cyclic scan (<500ms), took ${scanMs1.toFixed(1)}ms`);

    const holderSchema = classToSchema(AnyHolderDto);
    const tScan2 = performance.now();
    const parseRes = holderSchema.safeParse({ data: nodes[0] });
    const scanMs2 = performance.now() - tScan2;
    assert.equal(parseRes.ok, false);
    assert.equal(parseRes.issues[0]?.code, 'max_complexity');
    assert.ok(scanMs2 < 500, `Expected bounded safeParse cyclic scan (<500ms), took ${scanMs2.toFixed(1)}ms`);

    // 1. [M-5] Part B: acyclic nested-array diamond under @Type(() => Number) must enforce _budget in convertWithTypeCtor
    class ArrayDiamondDto {
      matrix;
    }
    IsOptional()(ArrayDiamondDto.prototype, 'matrix');
    Type(() => Number)(ArrayDiamondDto.prototype, 'matrix');

    let arrDag = ['1', '2'];
    for (let i = 0; i < 18; i += 1) {
      arrDag = [arrDag, arrDag];
    }
    const tArr = performance.now();
    assert.throws(
      () => plainToInstance(ArrayDiamondDto, { matrix: arrDag }),
      (err) => err instanceof SchemaValidationError && err.issues[0]?.code === 'max_complexity',
      'convertWithTypeCtor must bound nested-array diamond expansion with max_complexity',
    );
    const arrMs = performance.now() - tArr;
    assert.ok(arrMs < 500, `Expected bounded nested-array hydration (<500ms), took ${arrMs.toFixed(1)}ms`);

    // Also bounded when invoked via classToSchema().safeParse()
    const arrSchemaRes = classToSchema(ArrayDiamondDto).safeParse({ matrix: arrDag });
    assert.equal(arrSchemaRes.ok, false);
    assert.equal(arrSchemaRes.issues[0]?.code, 'max_complexity');

    // 2. [M-6] Plain-object cycles under @ValidateNested() @Type(() => PlainCycleNodeDto)
    class PlainCycleNodeDto {
      name;
      next;
      left;
      right;
    }
    IsString()(PlainCycleNodeDto.prototype, 'name');
    IsOptional()(PlainCycleNodeDto.prototype, 'next');
    ValidateNested()(PlainCycleNodeDto.prototype, 'next');
    Type(() => PlainCycleNodeDto)(PlainCycleNodeDto.prototype, 'next');
    IsOptional()(PlainCycleNodeDto.prototype, 'left');
    ValidateNested()(PlainCycleNodeDto.prototype, 'left');
    Type(() => PlainCycleNodeDto)(PlainCycleNodeDto.prototype, 'left');
    IsOptional()(PlainCycleNodeDto.prototype, 'right');
    ValidateNested()(PlainCycleNodeDto.prototype, 'right');
    Type(() => PlainCycleNodeDto)(PlainCycleNodeDto.prototype, 'right');

    // Direct self-cycle in plain object child
    const selfPlain = { name: 'self' };
    selfPlain.next = selfPlain;
    const selfRoot = new PlainCycleNodeDto();
    selfRoot.name = 'root';
    selfRoot.next = selfPlain;
    assert.deepEqual(validateSync(selfRoot), []);
    assert.deepEqual(await validate(selfRoot), []);

    // Mutual 2-node plain-object cycle (a <-> b) with branching edges
    const plainA = { name: 'A' };
    const plainB = { name: 'B' };
    plainA.left = plainB;
    plainA.right = plainB;
    plainB.left = plainA;
    plainB.right = plainA;
    const branchRoot = new PlainCycleNodeDto();
    branchRoot.name = 'root';
    branchRoot.next = plainA;
    const tCycle = performance.now();
    assert.deepEqual(validateSync(branchRoot), []);
    const cycleMs = performance.now() - tCycle;
    assert.ok(cycleMs < 200, `Expected fast plain-cycle validation (<200ms), took ${cycleMs.toFixed(1)}ms`);

    // Invalid property inside a plain cycle must still be caught cleanly
    const badPlain = { name: 999 };
    badPlain.next = badPlain;
    const badRoot = new PlainCycleNodeDto();
    badRoot.name = 'root';
    badRoot.next = badPlain;
    const badErrs = validateSync(badRoot);
    assert.equal(badErrs.length, 1);
    assert.equal(badErrs[0].property, 'next');

    // 3. [L-3] ClassObjectSchema.omit().passthrough() / .pick().passthrough() preserves projected-out keys
    //    while still respecting @Exclude() and explicit groups exclusions
    class ProjectionDto {
      name;
      bio;
      role;
      internalSecret;
    }
    IsString()(ProjectionDto.prototype, 'name');
    IsString()(ProjectionDto.prototype, 'bio');
    Expose({ groups: ['admin'] })(ProjectionDto.prototype, 'role');
    IsString({ groups: ['admin'] })(ProjectionDto.prototype, 'role');
    Exclude()(ProjectionDto.prototype, 'internalSecret');
    IsString()(ProjectionDto.prototype, 'internalSecret');

    const omittedPass = classToSchema(ProjectionDto).omit(['bio']).passthrough();
    const omittedOut = omittedPass.parse({
      name: 'Alice',
      bio: 42, // omitted DTO prop should pass through unvalidated like s.object().omit().passthrough()
      extraKey: 'kept',
      internalSecret: 'must-stay-excluded',
    });
    assert.equal(omittedOut.name, 'Alice');
    assert.equal(omittedOut.bio, 42);
    assert.equal(omittedOut.extraKey, 'kept');
    assert.equal(omittedOut.internalSecret, undefined);

    const pickedPass = classToSchema(ProjectionDto).pick(['name']).passthrough();
    const pickedOut = pickedPass.parse({
      name: 'Bob',
      bio: 'passed-through',
      extraKey: true,
      internalSecret: 'must-stay-excluded',
    });
    assert.equal(pickedOut.name, 'Bob');
    assert.equal(pickedOut.bio, 'passed-through');
    assert.equal(pickedOut.extraKey, true);
    assert.equal(pickedOut.internalSecret, undefined);

    // Explicit groups exclusion is still enforced even when omit().passthrough() is used
    const groupedOmitPass = classToSchema(ProjectionDto, { groups: ['user'] }).omit(['bio']).passthrough();
    const groupedOut = groupedOmitPass.parse({
      name: 'Carol',
      bio: 'omitted-kept',
      role: 'admin-should-not-leak',
      extraKey: 'kept',
    });
    assert.equal(groupedOut.name, 'Carol');
    assert.equal(groupedOut.bio, 'omitted-kept');
    assert.equal(groupedOut.role, undefined);
    assert.equal(groupedOut.extraKey, 'kept');
  });

  it('[L-2] ClassObjectSchema.extend() disables base DTO rules for overridden @Expose({ name }) aliased properties', () => {
    class AliasedExtendDto {
      userName;
      title;
    }
    Expose({ name: 'user_name' })(AliasedExtendDto.prototype, 'userName');
    IsString()(AliasedExtendDto.prototype, 'userName');
    MinLength(5)(AliasedExtendDto.prototype, 'userName');
    IsString()(AliasedExtendDto.prototype, 'title');

    // Overriding by @Expose({ name }) wire alias replaces the base @IsString/@MinLength rule cleanly
    const extended = classToSchema(AliasedExtendDto).extend({
      user_name: s.number().int(),
    });
    const ok = extended.parse({ user_name: 42, title: 'hello' });
    assert.equal(ok.user_name, 42);
    assert.equal(ok.title, 'hello');
    assert.equal(extended.safeParse({ user_name: 'not-a-number', title: 'hello' }).ok, false);

    // Also works in strict() mode and after partial()/required() on the aliased field
    const strictExt = classToSchema(AliasedExtendDto)
      .partial(['user_name'])
      .required(['user_name'])
      .extend({ user_name: s.number().optional() })
      .strict();
    const strictOk = strictExt.parse({ title: 'hello' });
    assert.equal(strictOk.title, 'hello');
    assert.equal(strictOk.user_name, undefined);
    assert.equal(strictExt.parse({ user_name: 7, title: 'hello' }).user_name, 7);
    assert.equal(strictExt.safeParse({ user_name: 7, title: 'hello', unknown: 1 }).ok, false);
  });
});
