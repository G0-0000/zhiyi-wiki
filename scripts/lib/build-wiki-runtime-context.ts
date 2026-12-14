/**
 * Deterministic runtime-context projection for the rebuilt Wiki ontology.
 *
 * Inputs are the hand-authored ontology records under `assets/wiki/`. The
 * output is the compact routing context the first-layer retrieval program is
 * allowed to see: the five categories, the two category relations, compact
 * project cards and canonical terms.
 *
 * `SCHEMA.md` fixes which fields survive the projection: §2.1 (category:
 * `id`, `label`, `scope`), §2.2 (project card: `id`, `name`, `category`,
 * `summary`, non-empty `aliases`), §2.3 (canonical term: `name`, `project`,
 * `aliases`) and §4 (routine context discipline). Evidence, source roots,
 * representative docs, status, notes, coverage and direct project
 * relationships never enter the projection; a term's `kind` is storage-only.
 *
 * The records are trusted, reviewed repository files parsed in their documented
 * shapes only. Everything below is pure except `writeRuntimeContextFile` and the
 * CLI: the parsers read text, the builder returns a fresh object, the renderer
 * returns text. Identical records therefore always produce identical bytes.
 */
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { lstat, open, readFile, rename, unlink } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

/**
 * Directory holding the hand-authored ontology records and the generated artifact.
 *
 * Order: `WIKI_ONTOLOGY_DIR`, then a `magic-context` plugin checkout's frozen test
 * fixtures (this file is reachable there through a symlink), then this workspace's
 * production `cache/ontology`.
 */
function resolveDefaultRecordDir(): string {
    const envDir = process.env.WIKI_ONTOLOGY_DIR?.trim();
    if (envDir) return resolve(envDir);
    const pluginAssets = resolve(process.cwd(), "../../assets/wiki");
    if (existsSync(join(pluginAssets, "PROJECT-CARDS.md"))) return pluginAssets;
    return resolve(here, "../../cache/ontology");
}

export const DEFAULT_RECORD_DIR = resolveDefaultRecordDir();

/** Default output: the generated artifact next to the hand-authored records. */
export const RUNTIME_CONTEXT_PATH = join(DEFAULT_RECORD_DIR, "runtime-context.json");

/** Version of the projection contract shared with the retrieval program. */
export const SCHEMA_VERSION = 1;

/** The five primary categories, in the order `SCHEMA.md` §2.1 fixes. */
export const WIKI_CATEGORY_ORDER = [
    "agents",
    "models",
    "inference",
    "services",
    "extensions",
] as const;

/** The only card statuses that may be projected; `excluded` cards never are. */
export const PROJECT_STATUSES = ["verified", "candidate"] as const;

export type WikiCategoryId = (typeof WIKI_CATEGORY_ORDER)[number];

export interface WikiCategory {
    id: string;
    label: string;
    scope: string;
}

export interface WikiCategoryRelation {
    subject: string;
    relation: string;
    object: string;
}

export interface WikiProject {
    id: string;
    name: string;
    category: string;
    summary: string;
    /** Omitted entirely when the card has no established aliases. */
    aliases?: string[];
}

export interface WikiTerm {
    name: string;
    project: string;
    /** Omitted entirely when the term has no established aliases. */
    aliases?: string[];
}

export interface WikiRuntimeContext {
    schemaVersion: typeof SCHEMA_VERSION;
    categories: WikiCategory[];
    category_relations: WikiCategoryRelation[];
    projects: WikiProject[];
    terms: WikiTerm[];
}

/** Row counts of one projection; the current records define the expected envelope. */
export interface RuntimeCounts {
    categories: number;
    categoryRelations: number;
    projects: number;
    terms: number;
}

/** `CATEGORIES.md` §1 and §3 records, in document order. */
export interface ParsedCategories {
    categories: WikiCategory[];
    relations: WikiCategoryRelation[];
}

/** One `terms:` entry of a project card, with the storage-only fields dropped. */
export interface ProjectCardTerm {
    name: string;
    project: string;
    aliases: string[];
}

/**
 * A parsed project card. Only the projected fields plus the nested terms are
 * modelled; the remaining storage fields stay in the Markdown record.
 */
export interface ProjectCard {
    id: string;
    name: string;
    category: string;
    summary: string;
    aliases: string[];
    terms: ProjectCardTerm[];
}

/**
 * The only approved category relations, in approved order (`CATEGORIES.md` §3,
 * `SCHEMA.md` §3.2). Direction is part of the record: the inverse of either pair
 * is a different, unapproved relation.
 */
const APPROVED_CATEGORY_RELATIONS: readonly WikiCategoryRelation[] = [
    { subject: "extensions", relation: "plugin_of", object: "agents" },
    { subject: "models", relation: "runs_on", object: "inference" },
];

const CATEGORY_FIELDS = new Set(["id", "label", "scope"]);
const RELATION_FIELDS = new Set(["subject", "relation", "object"]);
const PROJECT_FIELDS = new Set(["id", "name", "category", "summary", "aliases"]);
const TERM_FIELDS = new Set(["name", "project", "aliases"]);

const CATEGORY_TABLE_HEADER = ["id", "Label", "Scope"] as const;
const CATEGORY_RELATION_TABLE_HEADER = [
    "Subject category",
    "Relation",
    "Object category",
    "Routing meaning",
    "Limit",
] as const;

const YAML_FENCE_OPEN = "```yaml";
const FENCE_CLOSE = "```";

/**
 * Counts implied by the current hand-authored records, derived rather than
 * pinned: adding, removing or excluding a card never requires editing this
 * module. Excluded cards are not projected, so they are not counted.
 */
export function deriveExpectedCounts(cardsMarkdown: string): RuntimeCounts {
    const lines = normalizeNewlines(cardsMarkdown).split("\n");
    let projects = 0;
    let terms = 0;
    let index = 0;
    while (index < lines.length) {
        if ((lines[index] ?? "").trimEnd() !== YAML_FENCE_OPEN) {
            index++;
            continue;
        }
        const startLine = index + 1;
        const body: string[] = [];
        index++;
        while (index < lines.length && (lines[index] ?? "").trimEnd() !== FENCE_CLOSE) {
            body.push((lines[index] ?? "").trimEnd());
            index++;
        }
        if (index >= lines.length) {
            fail(`PROJECT-CARDS.md: unterminated yaml block starting at line ${startLine}`);
        }
        index++;
        let parsed: unknown = undefined;
        try {
            parsed = Bun.YAML.parse(body.join("\n"));
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            fail(`PROJECT-CARDS.md:${startLine}: invalid yaml: ${reason}`);
        }
        if (!isRecord(parsed)) fail(`PROJECT-CARDS.md:${startLine}: expected a yaml mapping`);
        if (parsed.status === "excluded") continue;
        projects++;
        if (Array.isArray(parsed.terms)) terms += parsed.terms.length;
    }
    return {
        categories: WIKI_CATEGORY_ORDER.length,
        categoryRelations: APPROVED_CATEGORY_RELATIONS.length,
        projects,
        terms,
    };
}

/** Derive the expected envelope from a record directory (default: the real one). */
export function loadCurrentCounts(recordDir: string = DEFAULT_RECORD_DIR): RuntimeCounts {
    return deriveExpectedCounts(readFileSync(join(recordDir, "PROJECT-CARDS.md"), "utf8"));
}

/** Counts of the records the resolved record directory currently carries. */
export const CURRENT_COUNTS: RuntimeCounts = existsSync(
    join(DEFAULT_RECORD_DIR, "PROJECT-CARDS.md"),
)
    ? loadCurrentCounts()
    : {
          categories: WIKI_CATEGORY_ORDER.length,
          categoryRelations: APPROVED_CATEGORY_RELATIONS.length,
          projects: 0,
          terms: 0,
      };

function fail(message: string): never {
    throw new Error(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown, where: string): string {
    if (typeof value !== "string" || value.trim() === "") {
        fail(`${where}: expected a non-empty string`);
    }
    return value;
}

/** A YAML list of non-empty strings; a missing or null field reads as an empty list. */
function readStringList(value: unknown, where: string): string[] {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) fail(`${where}: expected a list of strings`);
    return value.map((item: unknown) => nonEmptyString(item, `${where} entry`));
}

function compareText(left: string, right: string): number {
    if (left === right) return 0;
    return left < right ? -1 : 1;
}

function categoryOrderIndex(id: string): number {
    const index = WIKI_CATEGORY_ORDER.indexOf(id as WikiCategoryId);
    if (index < 0) {
        fail(`unknown category "${id}"; expected one of ${WIKI_CATEGORY_ORDER.join(", ")}`);
    }
    return index;
}

/** CRLF and lone CR are normalised once here, so every later split sees LF only. */
function normalizeNewlines(markdown: string): string {
    return markdown.replace(/\r\n?/g, "\n");
}

// ---------------------------------------------------------------------------
// Markdown table parsing (CATEGORIES.md)
// ---------------------------------------------------------------------------

/** Strip one layer of surrounding backticks from a table cell. */
function stripCell(cell: string): string {
    const trimmed = cell.trim();
    if (trimmed.length >= 2 && trimmed.startsWith("`") && trimmed.endsWith("`")) {
        return trimmed.slice(1, -1).trim();
    }
    return trimmed;
}

function splitRow(line: string): string[] {
    const trimmed = line.trim();
    const body = trimmed.endsWith("|") ? trimmed.slice(1, -1) : trimmed.slice(1);
    return body.split("|").map((cell) => stripCell(cell));
}

function isSeparatorRow(cells: readonly string[]): boolean {
    return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell));
}

function isTableLine(line: string): boolean {
    return line.trimStart().startsWith("|");
}

interface TableRow {
    /** 1-based line number in the source document. */
    line: number;
    cells: string[];
}

/** Find the table whose header cells match `signature` exactly, returning its body rows. */
function findTable(markdown: string, source: string, signature: readonly string[]): TableRow[] {
    const lines = markdown.split("\n");
    for (let index = 0; index < lines.length; index++) {
        if (!isTableLine(lines[index] ?? "")) continue;
        const header = splitRow(lines[index] ?? "");
        const matches =
            header.length === signature.length &&
            header.every((cell, position) => cell === signature[position]);
        if (!matches) {
            while (index + 1 < lines.length && isTableLine(lines[index + 1] ?? "")) index++;
            continue;
        }

        // Both tables carry a Markdown separator row: require it, at the header's
        // width, so a table missing its separator row cannot parse.
        const separatorLine = lines[index + 1];
        if (separatorLine === undefined || !isTableLine(separatorLine)) {
            fail(
                `${source}:${index + 1}: table "${signature.join(" | ")}" is missing its separator row`,
            );
        }
        const separatorCells = splitRow(separatorLine);
        if (separatorCells.length !== header.length) {
            fail(
                `${source}:${index + 2}: expected ${header.length} separator cells, found ${separatorCells.length}`,
            );
        }
        if (!isSeparatorRow(separatorCells)) {
            fail(
                `${source}:${index + 2}: table "${signature.join(" | ")}" has an invalid separator row`,
            );
        }

        let cursor = index + 2;

        const rows: TableRow[] = [];
        while (cursor < lines.length && isTableLine(lines[cursor] ?? "")) {
            const cells = splitRow(lines[cursor] ?? "");
            if (cells.length !== header.length) {
                fail(`${source}:${cursor + 1}: expected ${header.length} cells, found ${cells.length}`);
            }
            rows.push({ line: cursor + 1, cells });
            cursor++;
        }
        if (rows.length === 0) fail(`${source}: table "${signature.join(" | ")}" has no rows`);
        return rows;
    }
    return fail(`${source}: table "${signature.join(" | ")}" not found`);
}

/** Parse the category table and the category-relation table from `CATEGORIES.md`. */
export function parseCategoryMarkdown(markdown: string): ParsedCategories {
    const text = normalizeNewlines(markdown);
    const categoryRows = findTable(text, "CATEGORIES.md", CATEGORY_TABLE_HEADER);
    const relationRows = findTable(text, "CATEGORIES.md", CATEGORY_RELATION_TABLE_HEADER);

    const categories = categoryRows.map(({ line, cells }) => {
        const [id = "", label = "", scope = ""] = cells;
        return {
            id: nonEmptyString(id, `CATEGORIES.md:${line} id`),
            label: nonEmptyString(label, `CATEGORIES.md:${line} label`),
            scope: nonEmptyString(scope, `CATEGORIES.md:${line} scope`),
        };
    });

    const relations = relationRows.map(({ line, cells }) => {
        const [subject = "", relation = "", object = ""] = cells;
        return {
            subject: nonEmptyString(subject, `CATEGORIES.md:${line} subject category`),
            relation: nonEmptyString(relation, `CATEGORIES.md:${line} relation`),
            object: nonEmptyString(object, `CATEGORIES.md:${line} object category`),
        };
    });

    return { categories, relations };
}

// ---------------------------------------------------------------------------
// Project-card parsing (PROJECT-CARDS.md)
// ---------------------------------------------------------------------------

function readCardTerms(value: unknown, where: string): ProjectCardTerm[] {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) fail(`${where}: expected a list of term records`);
    return value.map((item: unknown, index) => {
        const termWhere = `${where} term ${index + 1}`;
        if (!isRecord(item)) fail(`${termWhere}: expected a yaml mapping`);
        return {
            name: nonEmptyString(item.name, `${termWhere} name`),
            project: nonEmptyString(item.project, `${termWhere} project`),
            aliases: readStringList(item.aliases, `${termWhere} aliases`),
        };
    });
}

function parseCardBlock(block: string, heading: string, startLine: number): ProjectCard {
    const where = `PROJECT-CARDS.md:${startLine} (card "${heading}")`;

    let parsed: unknown = undefined;
    try {
        parsed = Bun.YAML.parse(block);
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        fail(`${where}: invalid yaml: ${reason}`);
    }
    if (!isRecord(parsed)) fail(`${where}: expected a yaml mapping`);

    const id = nonEmptyString(parsed.id, `${where} id`);
    const name = nonEmptyString(parsed.name, `${where} name`);
    const category = nonEmptyString(parsed.category, `${where} category`);
    const summary = nonEmptyString(parsed.summary, `${where} summary`);
    const aliases = readStringList(parsed.aliases, `${where} aliases`);
    const terms = readCardTerms(parsed.terms, `${where} terms`);

    const status = parsed.status;
    if (status === undefined) fail(`${where}: the card must declare a status`);
    if (typeof status !== "string") fail(`${where}: unknown status ${JSON.stringify(status)}`);
    // `SCHEMA.md` §5: an excluded record must never be projected into routing context.
    if (status === "excluded") fail(`${where}: excluded project cards are not projected`);
    if (!PROJECT_STATUSES.some((known) => known === status)) {
        fail(`${where}: unknown status "${status}"; expected ${PROJECT_STATUSES.join(" or ")}`);
    }

    return { id, name, category, summary, aliases, terms };
}

/**
 * Parse every fenced `yaml` card block of `PROJECT-CARDS.md`, in document order.
 * A malformed or unterminated block fails the whole parse: cards are never
 * skipped silently.
 */
export function parseProjectCardsMarkdown(markdown: string): ProjectCard[] {
    const lines = normalizeNewlines(markdown).split("\n");
    const cards: ProjectCard[] = [];
    let heading = "";

    for (let index = 0; index < lines.length; index++) {
        const line = (lines[index] ?? "").trimEnd();

        if (line.startsWith("## ")) {
            heading = line.slice(3).trim();
            continue;
        }
        if (line !== YAML_FENCE_OPEN) continue;

        const startLine = index + 1;
        const body: string[] = [];
        index++;
        while (index < lines.length && (lines[index] ?? "").trimEnd() !== FENCE_CLOSE) {
            body.push((lines[index] ?? "").trimEnd());
            index++;
        }
        if (index >= lines.length) {
            fail(`PROJECT-CARDS.md: unterminated yaml block starting at line ${startLine}`);
        }
        cards.push(parseCardBlock(body.join("\n"), heading, startLine));
    }

    if (cards.length === 0) fail("PROJECT-CARDS.md: no yaml project cards found");
    return cards;
}

// ---------------------------------------------------------------------------
// Build
// ---------------------------------------------------------------------------

/** Flatten parsed records into the runtime projection, in deterministic order. */
export function buildRuntimeContext(input: {
    categories: readonly WikiCategory[];
    relations: readonly WikiCategoryRelation[];
    cards: readonly ProjectCard[];
}): WikiRuntimeContext {
    // Categories keep the five-schema order regardless of table row order.
    const categories = input.categories
        .map((category) => ({ ...category }))
        .sort((left, right) => categoryOrderIndex(left.id) - categoryOrderIndex(right.id));

    const projects = input.cards
        .map((card) => {
            const project: WikiProject = {
                id: card.id,
                name: card.name,
                category: card.category,
                summary: card.summary,
            };
            if (card.aliases.length > 0) project.aliases = [...card.aliases];
            return project;
        })
        .sort((left, right) => compareText(left.id, right.id));

    const terms = input.cards
        .flatMap((card) =>
            card.terms.map((term) => {
                const projected: WikiTerm = { name: term.name, project: term.project };
                if (term.aliases.length > 0) projected.aliases = [...term.aliases];
                return projected;
            }),
        )
        .sort(
            (left, right) =>
                compareText(left.project, right.project) || compareText(left.name, right.name),
        );

    const context: WikiRuntimeContext = {
        schemaVersion: SCHEMA_VERSION,
        categories,
        category_relations: input.relations.map((relation) => ({
            subject: relation.subject,
            relation: relation.relation,
            object: relation.object,
        })),
        projects,
        terms,
    };
    validateRuntimeContext(context);
    return context;
}

/** Build directly from the two Markdown records that carry machine-readable rows. */
export function buildRuntimeContextFromMarkdown(
    categoriesMarkdown: string,
    cardsMarkdown: string,
): WikiRuntimeContext {
    const { categories, relations } = parseCategoryMarkdown(categoriesMarkdown);
    const cards = parseProjectCardsMarkdown(cardsMarkdown);
    return buildRuntimeContext({ categories, relations, cards });
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

function assertOnlyFields(record: object, allowed: ReadonlySet<string>, where: string): void {
    for (const key of Object.keys(record)) {
        if (!allowed.has(key)) fail(`${where}: unexpected field "${key}"`);
    }
}

/** Compare a projection's row counts against an expected envelope. */
export function validateCounts(context: WikiRuntimeContext, expected: Partial<RuntimeCounts>): void {
    const actual: RuntimeCounts = {
        categories: context.categories.length,
        categoryRelations: context.category_relations.length,
        projects: context.projects.length,
        terms: context.terms.length,
    };
    const keys = ["categories", "categoryRelations", "projects", "terms"] as const;
    for (const key of keys) {
        const want = expected[key];
        if (want === undefined) continue;
        if (actual[key] !== want) fail(`${key}: expected ${want}, found ${actual[key]}`);
    }
}

function validateCategories(categories: readonly WikiCategory[]): void {
    if (categories.length === 0) fail("categories: expected at least one category");
    const seen = new Set<string>();
    let previousOrder = -1;
    for (const [index, category] of categories.entries()) {
        const where = `categories[${index}]`;
        assertOnlyFields(category, CATEGORY_FIELDS, where);
        const id = nonEmptyString(category.id, `${where}.id`);
        nonEmptyString(category.label, `${where}.label`);
        nonEmptyString(category.scope, `${where}.scope`);
        if (seen.has(id)) fail(`categories: duplicate category id "${id}"`);
        seen.add(id);
        const order = categoryOrderIndex(id);
        if (order <= previousOrder) {
            fail(
                `categories: "${id}" is out of the five-schema order (${WIKI_CATEGORY_ORDER.join(", ")})`,
            );
        }
        previousOrder = order;
    }
}

function validateCategoryRelations(
    relations: readonly WikiCategoryRelation[],
    knownCategories: ReadonlySet<string>,
): void {
    if (relations.length !== APPROVED_CATEGORY_RELATIONS.length) {
        fail(
            `category_relations: expected the ${APPROVED_CATEGORY_RELATIONS.length} approved relations, found ${relations.length}`,
        );
    }
    for (const [index, relation] of relations.entries()) {
        const where = `category_relations[${index}]`;
        assertOnlyFields(relation, RELATION_FIELDS, where);
        const subject = nonEmptyString(relation.subject, `${where}.subject`);
        const name = nonEmptyString(relation.relation, `${where}.relation`);
        const object = nonEmptyString(relation.object, `${where}.object`);
        if (!knownCategories.has(subject)) fail(`${where}.subject: unknown category "${subject}"`);
        if (!knownCategories.has(object)) fail(`${where}.object: unknown category "${object}"`);
        const approved = APPROVED_CATEGORY_RELATIONS[index];
        if (approved === undefined) fail(`${where}: unexpected relation`);
        if (
            approved.subject !== subject ||
            approved.relation !== name ||
            approved.object !== object
        ) {
            fail(
                `${where}: "${subject} ${name} ${object}" is not the approved relation "${approved.subject} ${approved.relation} ${approved.object}"`,
            );
        }
    }
}

function validateProjects(
    projects: readonly WikiProject[],
    knownCategories: ReadonlySet<string>,
): void {
    const identity = new Map<string, string>();
    const ids = new Set<string>();
    let previousId: string | undefined;

    for (const [index, project] of projects.entries()) {
        const where = `projects[${index}]`;
        assertOnlyFields(project, PROJECT_FIELDS, where);
        const id = nonEmptyString(project.id, `${where}.id`);
        if (/\s/.test(id) || id !== id.toLowerCase()) {
            fail(`${where}.id: expected a lowercase identifier without whitespace: "${id}"`);
        }
        if (ids.has(id)) fail(`projects: duplicate project id "${id}"`);
        ids.add(id);
        if (previousId !== undefined && compareText(previousId, id) >= 0) {
            fail(`${where}.id: projects are not sorted by id ("${previousId}" before "${id}")`);
        }
        previousId = id;

        const name = nonEmptyString(project.name, `${where}.name`);
        const category = nonEmptyString(project.category, `${where}.category`);
        if (!knownCategories.has(category)) fail(`${where}.category: unknown category "${category}"`);
        nonEmptyString(project.summary, `${where}.summary`);

        for (const token of [id, name]) {
            const key = token.toLowerCase();
            const owner = identity.get(key);
            if (owner !== undefined && owner !== id) {
                fail(`${where}: "${token}" collides with project "${owner}"`);
            }
            identity.set(key, id);
        }
    }

    // Second pass: every alias must resolve to exactly one identity, including a
    // project that sorts later. A casing variant of the owning project's own id
    // or name is expected and allowed.
    const aliasOwners = new Map<string, string>();
    for (const [index, project] of projects.entries()) {
        const where = `projects[${index}].aliases`;
        const aliases = project.aliases;
        if (aliases === undefined) continue;
        if (!Array.isArray(aliases) || aliases.length === 0) {
            fail(`${where}: omit the field when the card has no aliases`);
        }
        const seen = new Set<string>();
        for (const alias of aliases) {
            const value = nonEmptyString(alias, `${where} entry`);
            const key = value.toLowerCase();
            if (seen.has(key)) fail(`${where}: duplicate alias "${value}"`);
            seen.add(key);
            if (key === project.id.toLowerCase() || key === project.name.toLowerCase()) continue;
            const identityOwner = identity.get(key);
            if (identityOwner !== undefined) {
                fail(`${where}: alias "${value}" collides with project "${identityOwner}"`);
            }
            const aliasOwner = aliasOwners.get(key);
            if (aliasOwner !== undefined) {
                fail(`${where}: alias "${value}" collides with project "${aliasOwner}"`);
            }
            aliasOwners.set(key, project.id);
        }
    }
}

function validateTerms(terms: readonly WikiTerm[], projects: readonly WikiProject[]): void {
    const owners = new Set(projects.map((project) => project.id));
    // Canonical names by project and case-insensitive key, collected in a first
    // pass so a later alias can collide with a canonical name that sorts after it.
    const canonicalNames = new Map<string, string>();
    let previousProject: string | undefined;
    let previousName: string | undefined;

    for (const [index, term] of terms.entries()) {
        const where = `terms[${index}]`;
        assertOnlyFields(term, TERM_FIELDS, where);
        const name = nonEmptyString(term.name, `${where}.name`);
        const project = nonEmptyString(term.project, `${where}.project`);
        if (!owners.has(project)) fail(`${where}.project: unknown term project "${project}"`);

        const canonicalKey = `${project}\u0000${name.toLowerCase()}`;
        const owner = canonicalNames.get(canonicalKey);
        if (owner !== undefined) {
            fail(`terms: "${project}/${name}" duplicates the canonical term "${owner}"`);
        }
        canonicalNames.set(canonicalKey, `${project}/${name}`);

        if (
            previousProject !== undefined &&
            (project < previousProject ||
                (project === previousProject &&
                    previousName !== undefined &&
                    compareText(previousName, name) >= 0))
        ) {
            fail(
                `${where}: terms are not sorted by project/name ("${previousProject}/${previousName}" before "${project}/${name}")`,
            );
        }
        previousProject = project;
        previousName = name;
    }

    // Second pass over aliases, against the complete canonical set.
    const aliasOwners = new Map<string, string>();
    for (const [index, term] of terms.entries()) {
        const where = `terms[${index}]`;
        const name = nonEmptyString(term.name, `${where}.name`);
        const project = nonEmptyString(term.project, `${where}.project`);
        const termAliases = term.aliases;
        if (termAliases === undefined) continue;
        if (!Array.isArray(termAliases) || termAliases.length === 0) {
            fail(`${where}.aliases: omit the field when the term has no aliases`);
        }
        const seen = new Set<string>();
        for (const alias of termAliases) {
            const value = nonEmptyString(alias, `${where}.aliases entry`);
            const key = `${project}\u0000${value.toLowerCase()}`;
            if (seen.has(key)) fail(`${where}.aliases: duplicate alias "${value}"`);
            seen.add(key);
            const canonicalOwner = canonicalNames.get(key);
            if (canonicalOwner !== undefined) {
                fail(`${where}.aliases: alias "${value}" collides with the canonical term "${canonicalOwner}"`);
            }
            const aliasOwner = aliasOwners.get(key);
            if (aliasOwner !== undefined) {
                fail(`${where}.aliases: alias "${value}" collides with term "${aliasOwner}"`);
            }
            aliasOwners.set(key, `${project}/${name}`);
        }
    }
}

/**
 * Validate a projection against `SCHEMA.md` §5: shapes, the output-field
 * whitelist, the five-schema category order, the two approved directed
 * relations, unique project ids and known categories, unique canonical terms
 * with exact owners, case-insensitive canonical/alias collisions across the
 * whole term list, deterministic sort order and — when `expected` counts are
 * supplied — the exact record envelope.
 */
export function validateRuntimeContext(
    context: WikiRuntimeContext,
    expected?: Partial<RuntimeCounts>,
): void {
    if (!isRecord(context)) fail("runtime context: expected an object");
    if (context.schemaVersion !== SCHEMA_VERSION) {
        fail(`schemaVersion: expected ${SCHEMA_VERSION}, found ${String(context.schemaVersion)}`);
    }
    if (!Array.isArray(context.categories)) fail("categories: expected a list");
    if (!Array.isArray(context.category_relations)) fail("category_relations: expected a list");
    if (!Array.isArray(context.projects)) fail("projects: expected a list");
    if (!Array.isArray(context.terms)) fail("terms: expected a list");

    if (expected !== undefined) validateCounts(context, expected);
    validateCategories(context.categories);
    const knownCategories = new Set(context.categories.map((category) => category.id));
    validateCategoryRelations(context.category_relations, knownCategories);
    validateProjects(context.projects, knownCategories);
    validateTerms(context.terms, context.projects);
}

// ---------------------------------------------------------------------------
// Render and write
// ---------------------------------------------------------------------------

/** Pretty JSON, two spaces, trailing newline: the exact bytes of the artifact. */
export function renderRuntimeContextText(context: WikiRuntimeContext): string {
    return `${JSON.stringify(context, null, 2)}\n`;
}

/**
 * Write the artifact; an existing file is only replaced with `force`.
 *
 * shortcut: trusted local source and output directory; harden only if reused
 * across a trust boundary. A uniquely named temporary file in the target's own
 * directory plus a rename keeps a failed run from replacing a good artifact.
 */
export async function writeRuntimeContextFile(
    target: string,
    text: string,
    options: { force: boolean },
): Promise<void> {
    if (!options.force) {
        const exists = await lstat(target).then(
            () => true,
            (error: unknown) => {
                if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
                throw error;
            },
        );
        if (exists) fail(`refusing to overwrite ${target} without --force`);
    }

    const temporary = join(dirname(target), `.${basename(target)}.${randomUUID()}.tmp`);
    try {
        const handle = await open(temporary, "wx", 0o600);
        try {
            await handle.writeFile(text, "utf8");
            await handle.sync();
        } finally {
            await handle.close();
        }
        await rename(temporary, target);
    } catch (error) {
        await unlink(temporary).catch(() => undefined);
        throw error;
    }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
    const args = Bun.argv.slice(2);
    const unknown = args.filter((arg) => arg !== "--force");
    if (unknown.length > 0) fail(`unknown argument ${unknown[0]}`);
    const force = args.includes("--force");

    const recordDir = DEFAULT_RECORD_DIR;
    const categoriesMarkdown = await readFile(join(recordDir, "CATEGORIES.md"), "utf8");
    const cardsMarkdown = await readFile(join(recordDir, "PROJECT-CARDS.md"), "utf8");

    const context = buildRuntimeContextFromMarkdown(categoriesMarkdown, cardsMarkdown);
    // `buildRuntimeContextFromMarkdown` already validated the projection; the CLI
    // only adds the exact-count envelope check before touching the artifact.
    validateCounts(context, deriveExpectedCounts(cardsMarkdown));

    const text = renderRuntimeContextText(context);
    await writeRuntimeContextFile(RUNTIME_CONTEXT_PATH, text, { force });
    console.log(
        JSON.stringify({
            output: relative(process.cwd(), RUNTIME_CONTEXT_PATH),
            categories: context.categories.length,
            categoryRelations: context.category_relations.length,
            projects: context.projects.length,
            terms: context.terms.length,
            bytes: Buffer.byteLength(text, "utf8"),
        }),
    );
}

if (import.meta.main) {
    main().catch((error: unknown) => {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
    });
}