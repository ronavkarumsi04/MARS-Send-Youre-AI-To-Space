// Portions derived from openai/codex (https://github.com/openai/codex), file
// codex-rs/apply-patch/src/file_update.rs at revision f58acd6ede312266a7a0eaa63fd8dadacb4de239.
// Copyright 2025 OpenAI. Licensed under the Apache License, Version 2.0; see
// packages/codex-tools/third_party/codex/LICENSE.txt. Modified by MARS (TypeScript port).

import type { UpdateFileChunk } from "../types";
import {
  AmbiguousSequenceError,
  MAX_SEEK_LINE_COMPARISONS,
  type SeekBudget,
  SeekBudgetExceededError,
  seekSequence,
} from "./seek-sequence";
import { type Replacement, SourceFile } from "./source-file";

export class ReplacementError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReplacementError";
  }
}

/**
 * Computes the replacements that turn `originalLines` into the patched file.
 * Chunks are located in order: a `@@ ctx` line is sought from the current
 * position, then `old_lines` (retrying without a trailing empty line that
 * stands for the final newline). Parsed context lines are kept in place so
 * their exact text and terminators survive. A chunk without old lines is
 * inserted right after its `@@` anchor when it has one (MARS deviation:
 * upstream appends at end of file even after an anchor) and appended at end
 * of file otherwise. MARS bounds the whole search at
 * `MAX_SEEK_LINE_COMPARISONS` per hunk.
 */
export function computeReplacements(
  originalLines: readonly string[],
  path: string,
  chunks: readonly UpdateFileChunk[],
): Replacement[] {
  const budget: SeekBudget = { remaining: MAX_SEEK_LINE_COMPARISONS };
  try {
    return locateReplacements(originalLines, path, chunks, budget);
  } catch (error) {
    if (error instanceof SeekBudgetExceededError) {
      throw new ReplacementError(
        `Failed to apply chunks to ${path}: ${error.message}`,
      );
    }
    throw error;
  }
}

function locateReplacements(
  originalLines: readonly string[],
  path: string,
  chunks: readonly UpdateFileChunk[],
  budget: SeekBudget,
): Replacement[] {
  const replacements: Replacement[] = [];
  let lineIndex = 0;
  for (const [index, chunk] of chunks.entries()) {
    const seek = (pattern: readonly string[], eof = false) => {
      try {
        return seekSequence(
          originalLines,
          pattern,
          lineIndex,
          eof,
          budget,
          true,
        );
      } catch (error) {
        if (error instanceof AmbiguousSequenceError)
          throw new ReplacementError(
            `${path}, chunk ${index + 1}: ${error.message}.`,
          );
        throw error;
      }
    };
    if (chunk.change_context !== null) {
      const idx = seek([chunk.change_context]);
      if (idx === null) {
        throw new ReplacementError(
          `Failed to find context '${chunk.change_context.slice(0, 200)}' in ${path}${recoveryExcerpt(originalLines, [chunk.change_context], lineIndex, index)}`,
        );
      }
      lineIndex = idx + 1;
    }
    if (chunk.old_lines.length === 0) {
      const insertAt =
        chunk.change_context !== null ? lineIndex : originalLines.length;
      replacements.push([insertAt, 0, [...chunk.new_lines]]);
      continue;
    }
    let pattern: readonly string[] = chunk.old_lines;
    let newSlice: readonly string[] = chunk.new_lines;
    let found = seek(pattern, chunk.is_end_of_file);
    if (found === null && pattern[pattern.length - 1] === "") {
      pattern = pattern.slice(0, -1);
      if (newSlice[newSlice.length - 1] === "") {
        newSlice = newSlice.slice(0, -1);
      }
      found = seek(pattern, chunk.is_end_of_file);
    }
    if (found === null) {
      throw new ReplacementError(
        `Failed to find expected lines in ${path}:\n${chunk.old_lines
          .slice(0, 8)
          .map((line) => line.slice(0, 200))
          .join(
            "\n",
          )}${recoveryExcerpt(originalLines, chunk.old_lines, lineIndex, index)}`,
      );
    }
    let oldStart = 0;
    let newStart = 0;
    for (const [oldContext, newContext] of chunk.context_line_indices) {
      if (oldContext >= pattern.length || newContext >= newSlice.length) {
        break;
      }
      if (oldStart !== oldContext || newStart !== newContext) {
        replacements.push([
          found + oldStart,
          oldContext - oldStart,
          newSlice.slice(newStart, newContext),
        ]);
      }
      oldStart = oldContext + 1;
      newStart = newContext + 1;
    }
    if (oldStart !== pattern.length || newStart !== newSlice.length) {
      replacements.push([
        found + oldStart,
        pattern.length - oldStart,
        newSlice.slice(newStart),
      ]);
    }
    lineIndex = found + pattern.length;
  }
  replacements.sort((a, b) => a[0] - b[0]);
  return replacements;
}

function recoveryExcerpt(
  lines: readonly string[],
  expected: readonly string[],
  start: number,
  chunk: number,
): string {
  const samples = expected
    .slice(0, 8)
    .map((line) => line.trim().slice(0, 80))
    .filter(Boolean);
  let best = -1;
  let bestScore = 0;
  let earlier = -1;
  for (const [index, line] of lines.entries()) {
    const actual = line.trim().slice(0, 80);
    for (const sample of samples) {
      if (actual === sample && index < start) {
        earlier = index;
        continue;
      }
      if (index < start || !actual) continue;
      let prefix = 0;
      while (prefix < sample.length && actual[prefix] === sample[prefix])
        prefix++;
      const score =
        actual === sample
          ? 80 + sample.length
          : prefix >= 6 && prefix * 2 >= sample.length
            ? prefix
            : 0;
      if (score > bestScore) {
        best = index;
        bestScore = score;
      }
    }
  }
  if (best < 0 && earlier < 0) return "";
  const center = best < 0 ? earlier : best;
  const from = Math.max(0, center - 2);
  const excerpt = lines
    .slice(from, center + 3)
    .map(
      (line, offset) =>
        `${from + offset + 1}|${line.length > 200 ? `${line.slice(0, 200)}…` : line}`,
    )
    .join("\n");
  const ordering =
    best < 0
      ? " Matching text is before the current search position; check chunk order and anchors."
      : "";
  return `\nChunk ${chunk + 1} (search from line ${start + 1}).${ordering} Verify and copy the current context before retrying:\n${excerpt}`;
}

/** Applies `chunks` to `original` and returns the new file text. */
export function deriveNewContents(
  original: string,
  path: string,
  chunks: readonly UpdateFileChunk[],
): string {
  const source = SourceFile.parse(original);
  const replacements = computeReplacements(source.lineTexts(), path, chunks);
  source.applyReplacements(replacements);
  return source.contents();
}
