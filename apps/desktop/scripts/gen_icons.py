#!/usr/bin/env python3
"""Regenerate src/icons_generated.rs from assets/icons/*.svg (Lucide, ISC)."""
import os, re
root = os.path.join(os.path.dirname(__file__), "..")
icons_dir = os.path.join(root, "assets", "icons")
names = sorted(f[:-4] for f in os.listdir(icons_dir) if f.endswith(".svg"))
def camel(n):
    return "".join(p[:1].upper() + p[1:] for p in re.split(r"[-_]", n))
variants = sorted(((("I" + camel(n)) if camel(n)[0].isdigit() else camel(n)), n) for n in names)
out = ["// Generated from lucide-static 0.545.0 (ISC License — see assets/icons/LICENSE-lucide.txt).",
       "// Regenerate with scripts/gen_icons.py; do not edit by hand.", "",
       "#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]", "#[allow(dead_code)]", "pub enum Icon {"]
out += [f"    {c}," for c, _ in variants]
out += ["}", "", "impl Icon {", "    pub fn svg(self) -> &'static str {", "        match self {"]
out += [f'            Icon::{c} => include_str!("../assets/icons/{n}.svg"),' for c, n in variants]
out += ["        }", "    }", "    pub fn name(self) -> &'static str {", "        match self {"]
out += [f'            Icon::{c} => "{n}",' for c, n in variants]
out += ["        }", "    }", "    pub const ALL: &'static [Icon] = &["]
out += [f"        Icon::{c}," for c, _ in variants]
out += ["    ];", "}", ""]
open(os.path.join(root, "src", "icons_generated.rs"), "w").write("\n".join(out))
print(f"wrote {len(variants)} icons")
