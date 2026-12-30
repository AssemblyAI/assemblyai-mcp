import { z } from "zod";

export const MAX_ISSUES = 20;
/** Counting stops here, so a huge invalid list or record is not checked to its end. */
const MAX_COUNTED = 1000;
const MAX_KEY_CHARS = 100;
const MAX_MESSAGE_CHARS = 1000;

type Issue = z.core.$ZodIssue;

/** Drops a surrogate pair that the cut would split. */
function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max).replace(/[\ud800-\udbff]$/, "")}…` : text;
}

function unwrap(schema: z.core.$ZodType): z.core.$ZodType {
  let inner = schema;
  while (inner instanceof z.ZodOptional || inner instanceof z.ZodDefault) inner = inner.unwrap();
  return inner;
}

function repeats(schema: z.core.$ZodType): boolean {
  const inner = unwrap(schema);
  if (inner instanceof z.ZodArray || inner instanceof z.ZodRecord) return true;
  return inner instanceof z.ZodObject && Object.values(inner.shape).some(repeats);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Finds the same issues, in the same order, as parsing, but keeps only the first MAX_ISSUES of them. */
class IssueCollector {
  readonly kept: Issue[] = [];
  total = 0;
  clipped = false;
  private readonly shells = new Map<z.core.$ZodType, z.core.$ZodType>();

  collect(schema: z.core.$ZodType, value: unknown, path: PropertyKey[]): void {
    if (schema instanceof z.ZodOptional || schema instanceof z.ZodDefault) {
      if (value !== undefined) this.collect(schema.unwrap(), value, path);
    } else if (schema instanceof z.ZodArray && Array.isArray(value)) {
      for (let i = 0; i < value.length && this.total < MAX_COUNTED; i++) this.child(schema.element, value[i], path, i);
      if (schema.def.checks?.length) {
        this.leaf(this.shell(schema, () => schema.clone({ ...schema.def, element: z.unknown() })), value, path);
      }
    } else if (schema instanceof z.ZodRecord && isObject(value)) {
      for (const key of Object.keys(value)) {
        if (this.total >= MAX_COUNTED) break;
        // zod skips this key in a record.
        if (key !== "__proto__") this.child(schema.valueType, value[key], path, key);
      }
      this.leaf(this.shell(schema, () => schema.clone({ ...schema.def, valueType: z.unknown() })), value, path);
    } else if (schema instanceof z.ZodObject && isObject(value)) {
      for (const key of Object.keys(schema.shape)) this.child(schema.shape[key], value[key], path, key);
      const shape = () => Object.fromEntries(Object.keys(schema.shape).map((key) => [key, z.unknown().optional()]));
      this.leaf(this.shell(schema, () => schema.clone({ ...schema.def, shape: shape() })), value, path);
    } else {
      this.leaf(schema, value, path);
    }
  }

  /** The kept issues, then one that counts the rest. */
  issues(): Issue[] {
    const rest = this.total - this.kept.length;
    if (rest === 0) return this.kept;
    const count = this.total >= MAX_COUNTED ? `at least ${rest}` : rest;
    return [...this.kept, { code: "custom", path: [], message: `${count} more problem${rest === 1 ? "" : "s"}` }];
  }

  private child(schema: z.core.$ZodType, value: unknown, path: PropertyKey[], key: PropertyKey): void {
    path.push(key);
    this.collect(schema, value, path);
    path.pop();
  }

  /** The schema with its children unchecked, for the container's own rules. */
  private shell(schema: z.core.$ZodType, build: () => z.core.$ZodType): z.core.$ZodType {
    let shell = this.shells.get(schema);
    if (!shell) this.shells.set(schema, (shell = build()));
    return shell;
  }

  private leaf(schema: z.core.$ZodType, value: unknown, path: PropertyKey[]): void {
    if (this.total >= MAX_COUNTED || z.validate(schema, value)) return;
    if (this.kept.length >= MAX_ISSUES) {
      this.total++;
      return;
    }
    for (const issue of z.safeParse(schema, value).error?.issues ?? []) {
      this.total++;
      if (this.kept.length < MAX_ISSUES) this.kept.push(this.clipIssue(issue, path));
    }
  }

  private clipIssue(issue: Issue, prefix: PropertyKey[]): Issue {
    const fullPath = [...prefix, ...issue.path];
    const path = fullPath.map((key) => (typeof key === "string" ? clip(key, MAX_KEY_CHARS) : key));
    const message = clip(issue.message, MAX_MESSAGE_CHARS);
    if (message !== issue.message || path.some((key, i) => key !== fullPath[i])) this.clipped = true;
    return { ...issue, path, message };
  }
}

function isValid(schema: z.core.$ZodType, value: unknown): boolean {
  try {
    return z.validate(schema, value);
  } catch {
    // zod overflows the stack when it merges very many issues at once.
    return false;
  }
}

/** The issues to report instead of zod's own, or undefined when zod accepts the value or its own are already short. */
function boundedIssues(schema: z.core.$ZodType, value: unknown): Issue[] | undefined {
  if (isValid(schema, value)) return undefined;
  const collector = new IssueCollector();
  collector.collect(schema, value, []);
  return collector.total > MAX_ISSUES || collector.clipped ? collector.issues() : undefined;
}

/**
 * zod reports every bad item of a list, and the MCP SDK joins all of them into one error message.
 * A preprocess, because it leaves the JSON schema in `tools/list` as it is.
 */
export function boundInputErrors<T extends z.ZodRawShape>(shape: T): T {
  const bounded = Object.entries(shape).map(([key, schema]) => {
    if (!repeats(schema)) return [key, schema];
    const guard = (value: unknown, ctx: z.core.$RefinementCtx) => {
      for (const { path, message } of boundedIssues(schema, value) ?? []) ctx.addIssue({ code: "custom", path, message });
      return value;
    };
    return [key, z.preprocess(guard, schema)];
  });
  return Object.fromEntries(bounded) as T;
}
