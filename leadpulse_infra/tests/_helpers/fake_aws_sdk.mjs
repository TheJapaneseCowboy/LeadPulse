/**
 * In-memory stand-in for the AWS SDK v3 clients the Lambda handlers import
 * (@aws-sdk/client-dynamodb, lib-dynamodb, client-secrets-manager,
 * client-lambda, client-sqs, client-cognito-identity-provider). Loaded in
 * place of the real packages by register_fakes.mjs (module.register hooks),
 * so a handler test runs the REAL index.mjs control flow against a fake
 * DynamoDB that honours the condition and update expressions the handlers
 * use. Node builtins only. Not a general DynamoDB emulator: it implements
 * exactly the expression grammar found in lambda_src (see evalCondition /
 * applyUpdate) and throws on anything it does not understand, so a handler
 * change that needs more grammar fails loudly here instead of passing by
 * accident.
 */

// ── shared state the test file inspects / seeds ───────────────────────────────
export const fake = {
  tables:      new Map(),   // TableName → Map(`${PK}\u0000${SK}` → item)
  secrets:     new Map(),   // SecretId → object (serialised on read)
  invocations: [],          // LambdaClient InvokeCommand inputs (Payload parsed)
  sqs:         [],          // SQSClient SendMessageCommand inputs (MessageBody parsed)
  cognito:     [],          // Cognito admin commands (name + input)
  failNext:    null,        // { command: "GetCommand", error } → next matching send throws once
  log:         [],          // not used by the SDK fake; reserved for tests
};

export function resetFake() {
  fake.tables.clear(); fake.secrets.clear();
  fake.invocations.length = 0; fake.sqs.length = 0; fake.cognito.length = 0;
  fake.failNext = null; fake.log.length = 0;
  if (fake.assumedTenants) fake.assumedTenants.length = 0;
}

function tbl(name) {
  if (!name) throw new Error("fake ddb: TableName required");
  if (!fake.tables.has(name)) fake.tables.set(name, new Map());
  return fake.tables.get(name);
}
const k = (key) => `${key.PK}\u0000${key.SK}`;
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

/** Test helpers: seed and read rows directly. */
export function seed(table, item)        { tbl(table).set(k(item), clone(item)); }
export function getRow(table, PK, SK)    { return clone(tbl(table).get(k({ PK, SK }))) ?? null; }
export function rows(table, pred = () => true) { return [...tbl(table).values()].map(clone).filter(pred); }

function condErr() {
  const e = new Error("The conditional request failed");
  e.name = "ConditionalCheckFailedException";
  return e;
}

// ── expression helpers ────────────────────────────────────────────────────────
function attrName(tok, names) {
  if (tok.startsWith("#")) {
    if (!names || !(tok in names)) throw new Error(`fake ddb: unknown name alias ${tok}`);
    return names[tok];
  }
  return tok;
}
function attrVal(tok, values) {
  if (!tok.startsWith(":")) throw new Error(`fake ddb: expected a :value, got ${tok}`);
  if (!values || !(tok in values)) throw new Error(`fake ddb: missing value ${tok}`);
  return values[tok];
}
function cmp(a, op, b) {
  switch (op) {
    case "=":  return a === b;
    case "<>": return a !== b;
    case "<":  return a < b;
    case "<=": return a <= b;
    case ">":  return a > b;
    case ">=": return a >= b;
    default: throw new Error(`fake ddb: unsupported operator ${op}`);
  }
}

/**
 * Condition grammar (what lambda_src uses):
 *   attribute_exists(a) | attribute_not_exists(a) | a OP :v | begins_with(a, :v)
 *   joined with AND / OR, optional parentheses.
 */
export function evalCondition(expr, item, names, values) {
  if (!expr) return true;
  const toks = expr.match(/\(|\)|[^\s()]+/g) ?? [];
  let i = 0;
  const peek = () => toks[i];
  const next = () => toks[i++];
  function primary() {
    const t = next();
    if (t === "(") { const v = orExpr(); if (next() !== ")") throw new Error("fake ddb: ) expected"); return v; }
    if (t === "attribute_exists" || t === "attribute_not_exists" || t === "begins_with") {
      const open = next(); if (open !== "(") throw new Error("fake ddb: ( expected");
      const name = attrName(next().replace(/,$/, ""), names);
      if (t === "begins_with") {
        const v = attrVal(next(), values);
        if (next() !== ")") throw new Error("fake ddb: ) expected");
        return typeof item?.[name] === "string" && item[name].startsWith(v);
      }
      if (next() !== ")") throw new Error("fake ddb: ) expected");
      const exists = item != null && item[name] !== undefined;
      return t === "attribute_exists" ? exists : !exists;
    }
    const name = attrName(t, names);
    const op = next();
    if (op === "BETWEEN") {
      // `a BETWEEN :lo AND :hi` (simulator deliverDueReplies): the AND here binds
      // to BETWEEN, not to the surrounding conjunction. Inclusive, like DynamoDB.
      const lo = attrVal(next(), values);
      if (next() !== "AND") throw new Error("fake ddb: AND expected after BETWEEN");
      const hi = attrVal(next(), values);
      if (item == null || item[name] === undefined) return false;
      return cmp(item[name], ">=", lo) && cmp(item[name], "<=", hi);
    }
    const v = attrVal(next(), values);
    if (item == null || item[name] === undefined) return false;
    return cmp(item[name], op, v);
  }
  function andExpr() { let v = primary(); while (peek() === "AND") { next(); const r = primary(); v = v && r; } return v; }
  function orExpr()  { let v = andExpr(); while (peek() === "OR")  { next(); const r = andExpr();  v = v || r; } return v; }
  const out = orExpr();
  if (i !== toks.length) throw new Error(`fake ddb: trailing tokens in condition: ${expr}`);
  return out;
}

function splitTopLevel(s) {
  const out = []; let depth = 0, cur = "";
  for (const ch of s) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "," && depth === 0) { out.push(cur.trim()); cur = ""; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** Evaluate the right-hand side of a SET clause: :v | if_not_exists(a, :v) | list_append(x, y) | a. */
function evalOperand(src, item, names, values) {
  const s = src.trim();
  let m;
  if ((m = s.match(/^if_not_exists\((.+)\)$/))) {
    const [a, b] = splitTopLevel(m[1]);
    const name = attrName(a.trim(), names);
    return item[name] !== undefined ? clone(item[name]) : evalOperand(b, item, names, values);
  }
  if ((m = s.match(/^list_append\((.+)\)$/))) {
    const [a, b] = splitTopLevel(m[1]);
    const x = evalOperand(a, item, names, values) ?? [];
    const y = evalOperand(b, item, names, values) ?? [];
    return [...x, ...y];
  }
  if (s.startsWith(":")) return clone(attrVal(s, values));
  const name = attrName(s, names);
  return clone(item[name]);
}

/** UpdateExpression grammar: SET a = <operand>[, ...] | ADD a :n[, ...] | REMOVE a[, ...] in any order. */
export function applyUpdate(expr, item, names, values) {
  const out = { ...item };
  const sections = expr.match(/\b(SET|ADD|REMOVE|DELETE)\b[\s\S]*?(?=\b(?:SET|ADD|REMOVE|DELETE)\b|$)/g) ?? [];
  if (!sections.length) throw new Error(`fake ddb: cannot parse UpdateExpression ${expr}`);
  for (const sec of sections) {
    const kw = sec.match(/^\w+/)[0];
    const body = sec.slice(kw.length).trim();
    for (const clause of splitTopLevel(body)) {
      if (kw === "SET") {
        const eq = clause.indexOf("=");
        const name = attrName(clause.slice(0, eq).trim(), names);
        out[name] = evalOperand(clause.slice(eq + 1), out, names, values);
      } else if (kw === "ADD") {
        const [a, v] = clause.split(/\s+/);
        const name = attrName(a, names);
        out[name] = (Number(out[name] ?? 0)) + Number(attrVal(v, values));
      } else if (kw === "REMOVE") {
        delete out[attrName(clause.trim(), names)];
      } else {
        throw new Error(`fake ddb: unsupported update keyword ${kw}`);
      }
    }
  }
  return out;
}

/** KeyConditionExpression: `a = :v` optionally `AND begins_with(b, :w)` / `AND b = :w`. */
function matchesKeyCondition(expr, item, names, values) {
  return evalCondition(expr, item, names, values);
}

// ── command classes (shape-compatible with lib-dynamodb) ──────────────────────
class Cmd { constructor(input) { this.input = input; } }
export class GetCommand extends Cmd {}
export class PutCommand extends Cmd {}
export class UpdateCommand extends Cmd {}
export class DeleteCommand extends Cmd {}
export class QueryCommand extends Cmd {}
export class ScanCommand extends Cmd {}
export class BatchWriteCommand extends Cmd {}
export class TransactWriteCommand extends Cmd {}

function maybeFail(cmd) {
  const f = fake.failNext;
  if (f && f.command === cmd.constructor.name && (!f.when || f.when(cmd.input))) {
    fake.failNext = null;
    throw f.error ?? Object.assign(new Error("injected failure"), { name: "InternalServerError" });
  }
}

function doPut(input) {
  const t = tbl(input.TableName);
  const existing = t.get(k(input.Item));
  if (input.ConditionExpression && !evalCondition(input.ConditionExpression, existing, input.ExpressionAttributeNames, input.ExpressionAttributeValues)) throw condErr();
  t.set(k(input.Item), clone(input.Item));
  return {};
}
function doUpdate(input) {
  const t = tbl(input.TableName);
  const existing = t.get(k(input.Key));
  if (input.ConditionExpression && !evalCondition(input.ConditionExpression, existing, input.ExpressionAttributeNames, input.ExpressionAttributeValues)) throw condErr();
  const base = existing ?? { ...input.Key };           // UpdateItem upserts, like DynamoDB
  const updated = applyUpdate(input.UpdateExpression, base, input.ExpressionAttributeNames, input.ExpressionAttributeValues);
  t.set(k(input.Key), updated);
  if (input.ReturnValues === "ALL_NEW") return { Attributes: clone(updated) };
  if (input.ReturnValues === "UPDATED_NEW") return { Attributes: clone(updated) };
  return {};
}
function doDelete(input) {
  const t = tbl(input.TableName);
  const existing = t.get(k(input.Key));
  if (input.ConditionExpression && !evalCondition(input.ConditionExpression, existing, input.ExpressionAttributeNames, input.ExpressionAttributeValues)) throw condErr();
  t.delete(k(input.Key));
  return {};
}
function doQuery(input) {
  const t = tbl(input.TableName);
  let items = [...t.values()].filter((it) => matchesKeyCondition(input.KeyConditionExpression, it, input.ExpressionAttributeNames, input.ExpressionAttributeValues));
  if (input.FilterExpression) items = items.filter((it) => evalCondition(input.FilterExpression, it, input.ExpressionAttributeNames, input.ExpressionAttributeValues));
  items.sort((a, b) => (a.SK < b.SK ? -1 : a.SK > b.SK ? 1 : 0));
  if (input.ScanIndexForward === false) items.reverse();
  if (input.Limit) items = items.slice(0, input.Limit);
  return { Items: items.map(clone), Count: items.length };
}

/** Low-level client (fub_oauth_init writes STATE# with PutItemCommand): the
 *  Item arrives as an AttributeValue map ({S}/{N}/{BOOL}/{NULL}/{L}/{M}); we
 *  unmarshal it into the same per-table store the document client uses. */
export class PutItemCommand extends Cmd {}
function unmarshalAv(av) {
  if (av == null || typeof av !== "object") return av;
  if ("S" in av) return av.S;
  if ("N" in av) return Number(av.N);
  if ("BOOL" in av) return av.BOOL;
  if ("NULL" in av) return null;
  if ("L" in av) return av.L.map(unmarshalAv);
  if ("M" in av) return Object.fromEntries(Object.entries(av.M).map(([k2, v]) => [k2, unmarshalAv(v)]));
  if ("SS" in av) return new Set(av.SS);
  return av;
}
export class DynamoDBClient {
  constructor() {}
  async send(cmd) {
    maybeFail(cmd);
    if (cmd instanceof PutItemCommand) {
      const input = { ...cmd.input, Item: Object.fromEntries(Object.entries(cmd.input.Item).map(([k2, v]) => [k2, unmarshalAv(v)])) };
      return doPut(input);
    }
    throw new Error(`fake ddb (low-level client): unsupported command ${cmd.constructor.name}`);
  }
}
export class DynamoDBDocumentClient {
  static from() { return new DynamoDBDocumentClient(); }
  async send(cmd) {
    maybeFail(cmd);
    const input = cmd.input;
    if (cmd instanceof GetCommand)    { const it = tbl(input.TableName).get(k(input.Key)); return it ? { Item: clone(it) } : {}; }
    if (cmd instanceof PutCommand)    return doPut(input);
    if (cmd instanceof UpdateCommand) return doUpdate(input);
    if (cmd instanceof DeleteCommand) return doDelete(input);
    if (cmd instanceof QueryCommand)  return doQuery(input);
    if (cmd instanceof ScanCommand)   return { Items: rows(input.TableName) };
    if (cmd instanceof BatchWriteCommand) {
      for (const [table, reqs] of Object.entries(input.RequestItems ?? {})) {
        for (const r of reqs) {
          if (r.PutRequest) tbl(table).set(k(r.PutRequest.Item), clone(r.PutRequest.Item));
          if (r.DeleteRequest) tbl(table).delete(k(r.DeleteRequest.Key));
        }
      }
      return { UnprocessedItems: {} };
    }
    if (cmd instanceof TransactWriteCommand) {
      // All-or-nothing: evaluate every condition against the pre-state first.
      const reasons = [];
      let failed = false;
      for (const ti of input.TransactItems) {
        const op = ti.Put ? "Put" : ti.Update ? "Update" : ti.Delete ? "Delete" : null;
        if (!op) throw new Error("fake ddb: unsupported transact item");
        const inp = ti[op];
        const keyObj = op === "Put" ? inp.Item : inp.Key;
        const existing = tbl(inp.TableName).get(k(keyObj));
        const ok = !inp.ConditionExpression || evalCondition(inp.ConditionExpression, existing, inp.ExpressionAttributeNames, inp.ExpressionAttributeValues);
        reasons.push({ Code: ok ? "None" : "ConditionalCheckFailed" });
        if (!ok) failed = true;
      }
      if (failed) {
        const e = new Error("Transaction cancelled");
        e.name = "TransactionCanceledException";
        e.CancellationReasons = reasons;
        throw e;
      }
      for (const ti of input.TransactItems) {
        if (ti.Put) doPut({ ...ti.Put, ConditionExpression: undefined });
        if (ti.Update) doUpdate({ ...ti.Update, ConditionExpression: undefined });
        if (ti.Delete) doDelete({ ...ti.Delete, ConditionExpression: undefined });
      }
      return {};
    }
    throw new Error(`fake ddb: unsupported command ${cmd.constructor.name}`);
  }
}

// ── Secrets Manager ───────────────────────────────────────────────────────────
export class GetSecretValueCommand extends Cmd {}
export class CreateSecretCommand extends Cmd {}
export class SecretsManagerClient {
  async send(cmd) {
    maybeFail(cmd);
    if (cmd instanceof CreateSecretCommand) {
      const { Name, SecretString } = cmd.input;
      if (fake.secrets.has(Name)) { const e = new Error(`The operation failed because the secret ${Name} already exists.`); e.name = "ResourceExistsException"; throw e; }
      fake.secrets.set(Name, SecretString); return { Name, ARN: `arn:aws:secretsmanager:fake:${Name}` };
    }
    const id = cmd.input.SecretId;
    if (!fake.secrets.has(id)) { const e = new Error(`Secrets Manager can't find the specified secret. (${id})`); e.name = "ResourceNotFoundException"; throw e; }
    const v = fake.secrets.get(id);
    return { SecretString: typeof v === "string" ? v : JSON.stringify(v) };
  }
}

// ── Lambda ────────────────────────────────────────────────────────────────────
export class InvokeCommand extends Cmd {}
export class LambdaClient {
  async send(cmd) {
    maybeFail(cmd);
    const { FunctionName, InvocationType, Payload } = cmd.input;
    let parsed = null;
    try { parsed = JSON.parse(Buffer.from(Payload).toString("utf8")); } catch { parsed = null; }
    fake.invocations.push({ FunctionName, InvocationType, Payload: parsed });
    return { StatusCode: InvocationType === "Event" ? 202 : 200 };
  }
}

// ── SQS ───────────────────────────────────────────────────────────────────────
export class SendMessageCommand extends Cmd {}
export class SQSClient {
  async send(cmd) {
    maybeFail(cmd);
    const { QueueUrl, MessageBody } = cmd.input;
    let parsed = null;
    try { parsed = JSON.parse(MessageBody); } catch { parsed = MessageBody; }
    fake.sqs.push({ QueueUrl, body: parsed });
    return { MessageId: `fake-${fake.sqs.length}` };
  }
}

// ── Cognito ───────────────────────────────────────────────────────────────────
export class AdminCreateUserCommand extends Cmd {}
export class AdminSetUserPasswordCommand extends Cmd {}
export class AdminInitiateAuthCommand extends Cmd {}
export class AdminDeleteUserCommand extends Cmd {}
export class CognitoIdentityProviderClient {
  async send(cmd) {
    maybeFail(cmd);
    fake.cognito.push({ name: cmd.constructor.name, input: cmd.input });
    if (cmd instanceof AdminInitiateAuthCommand) {
      return { AuthenticationResult: { AccessToken: "fake-access", IdToken: "fake-id", RefreshToken: "fake-refresh", ExpiresIn: 3600, TokenType: "Bearer" } };
    }
    return {};
  }
}

// ── SES (imported by some lambdas; never exercised here) ─────────────────────
export class SendEmailCommand extends Cmd {}
export class SESClient { async send() { return { MessageId: "fake" }; } }

// ── STS (dashboard/index.mjs tenantClient: AssumeRole with a session tag). The
// fake hands back inert credentials and records the tag so a test can assert
// which tenant a handler scoped itself to. ────────────────────────────────────
export class AssumeRoleCommand extends Cmd {}
export class STSClient {
  async send(cmd) {
    maybeFail(cmd);
    const tenant = (cmd.input?.Tags ?? []).find((t) => t.Key === "tenant_id")?.Value ?? null;
    fake.assumedTenants.push(tenant);
    return { Credentials: { AccessKeyId: "AKIAFAKE", SecretAccessKey: "fake", SessionToken: `fake-${tenant ?? "none"}` } };
  }
}
fake.assumedTenants = [];

// ── S3 (imported by the dashboard for the archive tab; never exercised here) ──
export class ListObjectsV2Command extends Cmd {}
export class GetObjectCommand extends Cmd {}
export class ListObjectVersionsCommand extends Cmd {}
export class DeleteObjectsCommand extends Cmd {}
export class S3Client { async send(cmd) { throw new Error(`fake s3: unsupported command ${cmd.constructor.name}`); } }
