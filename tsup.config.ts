import { defineConfig } from 'tsup';
import ts from 'typescript';

interface TextEdit {
  start: number;
  end: number;
  replacement: string;
}

function unwrapParens(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (ts.isParenthesizedExpression(current)) {
    current = current.expression;
  }
  return current;
}

function collectTargetIdentifiers(expr: ts.Expression, out: Set<string>): void {
  const unwrapped = unwrapParens(expr);
  if (ts.isIdentifier(unwrapped)) {
    out.add(unwrapped.text);
    return;
  }
  if (ts.isArrayLiteralExpression(unwrapped)) {
    for (const elem of unwrapped.elements) {
      collectTargetIdentifiers(elem, out);
    }
    return;
  }
  if (ts.isSpreadElement(unwrapped)) {
    collectTargetIdentifiers(unwrapped.expression, out);
    return;
  }
  if (ts.isObjectLiteralExpression(unwrapped)) {
    for (const prop of unwrapped.properties) {
      if (ts.isShorthandPropertyAssignment(prop)) {
        out.add(prop.name.text);
      } else if (ts.isPropertyAssignment(prop)) {
        collectTargetIdentifiers(prop.initializer, out);
      } else if (ts.isSpreadAssignment(prop)) {
        collectTargetIdentifiers(prop.expression, out);
      }
    }
    return;
  }
  if (ts.isBinaryExpression(unwrapped) && unwrapped.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
    collectTargetIdentifiers(unwrapped.left, out);
  }
}

function collectBindingNames(bindingName: ts.BindingName, out: string[]): void {
  if (ts.isIdentifier(bindingName)) {
    out.push(bindingName.text);
    return;
  }
  for (const elem of bindingName.elements) {
    if (ts.isBindingElement(elem)) {
      collectBindingNames(elem.name, out);
    }
  }
}

function isVarDeclarationList(declList: ts.VariableDeclarationList): boolean {
  return (declList.flags & (ts.NodeFlags.Const | ts.NodeFlags.Let)) === 0;
}

function isAssignmentOperator(kind: ts.SyntaxKind): boolean {
  return kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment;
}

function collectReassignedNames(sourceFile: ts.SourceFile): Set<string> {
  const reassigned = new Set<string>();
  const topLevelSeen = new Set<string>();

  for (const stmt of sourceFile.statements) {
    if (ts.isVariableStatement(stmt) && isVarDeclarationList(stmt.declarationList)) {
      const boundNames: string[] = [];
      for (const decl of stmt.declarationList.declarations) {
        collectBindingNames(decl.name, boundNames);
      }
      for (const name of boundNames) {
        if (topLevelSeen.has(name)) {
          reassigned.add(name);
        } else {
          topLevelSeen.add(name);
        }
      }
    }
  }

  const visit = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node) && isAssignmentOperator(node.operatorToken.kind)) {
      collectTargetIdentifiers(node.left, reassigned);
    } else if (
      (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
      (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)
    ) {
      const operand = unwrapParens(node.operand);
      if (ts.isIdentifier(operand)) {
        reassigned.add(operand.text);
      }
    } else if (
      (ts.isForInStatement(node) || ts.isForOfStatement(node)) &&
      !ts.isVariableDeclarationList(node.initializer)
    ) {
      collectTargetIdentifiers(node.initializer, reassigned);
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return reassigned;
}

function applyEditsDescending(code: string, edits: TextEdit[]): string {
  const sorted = [...edits].sort((a, b) => b.start - a.start || b.end - a.end);
  let lastStart = code.length + 1;
  let result = code;
  for (const edit of sorted) {
    if (edit.end > lastStart) {
      throw new Error(`Overlapping AST edit detected at [${edit.start}, ${edit.end}]`);
    }
    result = result.slice(0, edit.start) + edit.replacement + result.slice(edit.end);
    lastStart = edit.start;
  }
  return result;
}

/**
 * Esbuild lowers top-level `const`, `let`, and `class` declarations in bundled modules to `var`
 * to accommodate circular module hoisting. Because `allegro-lokalnie-mcp` maintains a strict
 * acyclic dependency graph, this AST pass restores idiomatic ES2022 `class`, `let`, and `const`
 * declarations in `dist/index.js` so the bundled output contains zero `var` keywords.
 */
export function modernizeBundledEsmOutput(code: string): string {
  const sourceFile = ts.createSourceFile(
    'dist/index.js',
    code,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS
  );
  const reassignedNames = collectReassignedNames(sourceFile);
  const declaredTopLevelNames = new Set<string>();
  const edits: TextEdit[] = [];

  for (const stmt of sourceFile.statements) {
    if (!ts.isVariableStatement(stmt)) {
      continue;
    }
    const declList = stmt.declarationList;
    if (!isVarDeclarationList(declList)) {
      continue;
    }

    const boundNames: string[] = [];
    for (const decl of declList.declarations) {
      collectBindingNames(decl.name, boundNames);
    }

    const alreadyDeclaredCount = boundNames.filter((name) => declaredTopLevelNames.has(name)).length;
    if (alreadyDeclaredCount > 0) {
      if (alreadyDeclaredCount !== boundNames.length) {
        throw new Error(
          `Unsupported mixed top-level var redeclaration: ${stmt.getText(sourceFile)}`
        );
      }

      const modifiers = ts.getModifiers(stmt);
      const hasModifiers = (modifiers?.length ?? 0) > 0;
      const allUninitialized = declList.declarations.every((decl) => !decl.initializer);

      if (!hasModifiers && allUninitialized) {
        edits.push({
          start: stmt.getStart(sourceFile),
          end: stmt.end,
          replacement: '',
        });
        continue;
      }

      const singleDecl = declList.declarations.length === 1 ? declList.declarations[0] : undefined;
      if (!hasModifiers && singleDecl && ts.isIdentifier(singleDecl.name) && singleDecl.initializer) {
        edits.push({
          start: declList.getStart(sourceFile),
          end: singleDecl.name.getStart(sourceFile),
          replacement: '',
        });
        continue;
      }

      throw new Error(
        `Unsupported top-level var redeclaration: ${stmt.getText(sourceFile)}`
      );
    }

    for (const name of boundNames) {
      declaredTopLevelNames.add(name);
    }

    const singleDecl = declList.declarations.length === 1 ? declList.declarations[0] : undefined;
    if (
      singleDecl &&
      ts.isIdentifier(singleDecl.name) &&
      !reassignedNames.has(singleDecl.name.text) &&
      singleDecl.initializer &&
      ts.isClassExpression(singleDecl.initializer) &&
      !singleDecl.initializer.name &&
      (singleDecl.initializer.heritageClauses?.length ?? 0) <= 1
    ) {
      const declListStart = declList.getStart(sourceFile);
      const classKeywordEnd = singleDecl.initializer.getStart(sourceFile) + 'class'.length;
      edits.push({
        start: declListStart,
        end: classKeywordEnd,
        replacement: `class ${singleDecl.name.text}`,
      });
      if (code[stmt.end - 1] === ';') {
        edits.push({
          start: stmt.end - 1,
          end: stmt.end,
          replacement: '',
        });
      }
      continue;
    }

    const needsLet =
      declList.declarations.some((decl) => !decl.initializer) ||
      boundNames.some((name) => reassignedNames.has(name));
    const keyword = needsLet ? 'let' : 'const';
    const kwStart = declList.getStart(sourceFile);
    if (code.slice(kwStart, kwStart + 3) !== 'var') {
      throw new Error(`Expected 'var' keyword at offset ${kwStart}`);
    }
    edits.push({
      start: kwStart,
      end: kwStart + 3,
      replacement: keyword,
    });
  }

  return applyEditsDescending(code, edits);
}

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm'],
  target: 'es2022',
  platform: 'node',
  outDir: 'dist',
  clean: true,
  sourcemap: true,
  dts: true,
  splitting: false,
  shims: false,
  banner: {
    js: '#!/usr/bin/env node',
  },
  onSuccess: async () => {
    try {
      const fs = await import('node:fs');
      fs.chmodSync('dist/index.js', 0o755);
    } catch {
      // Ignored on non-POSIX platforms (e.g., Windows)
    }
  },
  plugins: [
    {
      name: 'modernize-es2022-declarations',
      renderChunk(code) {
        return {
          code: modernizeBundledEsmOutput(code),
          map: null,
        };
      },
    },
  ],
});
