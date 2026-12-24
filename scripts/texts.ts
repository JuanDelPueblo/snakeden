import { parse } from "@babel/parser";

/** A text in the code that a person can read or hear. */
export type Text = {
  /** What is put in at run time is "…". */
  text: string;
  line: number;
  /** What holds it, such as "aria-label" or "title". */
  name?: string;
};

type Node = {
  type: string;
  loc: { start: { line: number } };
  [key: string]: unknown;
};

const isNode = (value: unknown): value is Node =>
  typeof value === "object" && value !== null && "type" in value;

/** Only people who look into a log or repair the code read what these get. */
const forLogs = new Set(["Error", "TypeError", "logError"]);
const nameOf = (node: unknown): string | undefined => {
  if (!isNode(node)) return undefined;
  if (node.type === "MemberExpression") {
    return `${nameOf(node.object)}.${nameOf(node.property)}`;
  }
  const { name, value } = node;
  if (typeof name === "string") return name;
  return typeof value === "string" ? value : undefined;
};

function isForLogs({ type, callee }: Node): boolean {
  if (type !== "CallExpression" && type !== "NewExpression") return false;
  const name = nameOf(callee) ?? "";
  return forLogs.has(name) || name.startsWith("console.");
}

/** What an expression says, as far as the code tells it. Undefined for anything but a text. */
function textOf(node: Node): string | undefined {
  switch (node.type) {
    case "StringLiteral":
      return node.value as string;
    case "TemplateLiteral": {
      const quasis = node.quasis as { value: { cooked: string } }[];
      return quasis.map(({ value }) => value.cooked).join("…");
    }
    case "BinaryExpression": {
      if (node.operator !== "+") return undefined;
      const [left, right] = [node.left, node.right].map((side) =>
        textOf(side as Node),
      );
      if (left === undefined && right === undefined) return undefined;
      return `${left ?? "…"}${right ?? "…"}`;
    }
    default:
      return undefined;
  }
}

/** The words of an element and of everything in it, in the order in which they are read. */
function wordsOf(children: Node[]): string {
  return children
    .map((child) => {
      switch (child.type) {
        case "JSXText":
          return (child.value as string)
            .replace(/^\s*\n\s*|\s*\n\s*$/g, "")
            .replace(/\s*\n\s*/g, " ");
        case "JSXExpressionContainer": {
          const inner = child.expression as Node;
          if (inner.type === "JSXEmptyExpression") return "";
          return textOf(inner) ?? "…";
        }
        case "JSXElement":
          return isBlock(child) ? "\n" : wordsOf(child.children as Node[]);
        default:
          return "…";
      }
    })
    .join("");
}

/** Elements inside of a sentence. Everything else begins a text of its own. */
const inline = new Set([
  "TextLink",
  "b",
  "code",
  "strong",
  "em",
  "RelativeTime",
]);
const isBlock = ({ openingElement }: Node) =>
  !inline.has(nameOf((openingElement as Node).name) ?? "");

/** All texts of a file that look like words for people. */
export function textsIn(source: string, isJsx: boolean): Text[] {
  const texts: Text[] = [];
  const { program } = parse(source, {
    sourceType: "module",
    plugins: isJsx ? ["typescript", "jsx"] : ["typescript"],
  });
  const add = (text: string, node: Node, name?: string) => {
    if (/[A-Za-z]{2}/.test(text)) {
      texts.push({ text, line: node.loc.start.line, ...(name && { name }) });
    }
  };
  function visit(node: Node, name?: string, inWords = false): void {
    if (node.type.startsWith("TS") && node.type !== "TSAsExpression") {
      if (!("expression" in node)) return;
    }
    if (node.type === "ImportDeclaration" || isForLogs(node)) return;
    if (node.type === "JSXElement" || node.type === "JSXFragment") {
      const isStart = !inWords || node.type === "JSXFragment" || isBlock(node);
      if (isStart) {
        for (const part of wordsOf(node.children as Node[]).split("\n")) {
          if (/[A-Za-z]{2}/.test(part.replaceAll("…", ""))) add(part, node);
        }
      }
      if (node.openingElement) visit(node.openingElement as Node);
      for (const child of node.children as Node[])
        visit(child, undefined, true);
      return;
    }
    if (node.type === "JSXText") return;
    if (node.type === "JSXExpressionContainer" && inWords) {
      const inner = node.expression as Node;
      if (textOf(inner) !== undefined) {
        // Only the values in it are something new.
        for (const value of Object.values(inner)) {
          if (Array.isArray(value)) {
            for (const one of value) if (isNode(one)) visit(one);
          }
        }
        return;
      }
      return visit(inner, undefined, false);
    }
    const text = textOf(node);
    if (text !== undefined) add(text, node, name);
    const isSum = text !== undefined && node.type === "BinaryExpression";
    for (const [key, value] of Object.entries(node)) {
      if (key === "loc" || key === "key" || key === "typeAnnotation") continue;
      const next =
        node.type === "ObjectProperty"
          ? nameOf(node.key)
          : node.type === "JSXAttribute"
            ? nameOf(node.name)
            : node.type === "CallExpression" || node.type === "NewExpression"
              ? nameOf(node.callee)
              : name;
      for (const one of Array.isArray(value) ? value : [value]) {
        if (!isNode(one)) continue;
        if (isSum && textOf(one) !== undefined) continue;
        visit(one, next);
      }
    }
  }
  visit(program as unknown as Node);
  return texts;
}

/** Words that make "This" a name for nothing. With a noun behind it, such as in "This machine", it's fine. */
const verbs =
  "is|isn't|are|aren't|was|wasn't|were|has|hasn't|have|had|can|can't|could|couldn't|will|won't|would|wouldn't|does|doesn't|did|didn't|must|may|might|also|only|always|never|asks|began|changes|comes|deletes|did|ends|goes|happens|installs|keeps|leads|looks|makes|means|needs|puts|refers|removes|restarts|runs|saves|sets|shows|starts|stopped|stops|takes|took|turns|uses|went|works";
const badStart = new RegExp(
  `^["“'(]?(?:It|It's|It'll|What|What's|Here's|Here (?:is|are)|There's|There (?:is|isn't|are|aren't|was|were)|(?:This|These) (?:${verbs}))(?![\\w'])`,
);

/**
 * The sentences of a text that begin with "It", "What", a vague "This", "Here's" or "There is". A short
 * question such as "What changed?" is fine.
 */
export const badStartsIn = (text: string): string[] =>
  text
    // What stands behind these is a comment in a file or a query.
    .replace(/^\s*(?:#|--) .*$/gm, "")
    .split(/\n+|(?<=[.!?:…]["”')]?)\s+(?=["“'(]?[A-Z])/)
    .map((one) => one.trim())
    .filter((one) => badStart.test(one) && !/^What[^.]{0,40}\?$/.test(one));

/** What a shell script says to people. */
export const shellTexts = (source: string): Text[] =>
  source.split("\n").flatMap((line, index) =>
    line.trimStart().startsWith("#")
      ? []
      : [...line.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g)].map((found) => ({
          text: found[1] ?? found[2] ?? "",
          line: index + 1,
        })),
  );
