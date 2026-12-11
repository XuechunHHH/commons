#!/usr/bin/env bash
# Renders the architecture diagrams in docs/architecture/ from their PlantUML
# sources (*.puml) to SVG, on this machine. Nothing is fetched and no PlantUML
# server is used: the jar runs locally under a security profile that lets it
# read only docs/architecture/.
#
# Needs, as dev-only tools that are never committed:
#   - the MIT-licensed PlantUML jar, net.sourceforge.plantuml:plantuml-mit,
#     version PLANTUML_VERSION from Maven Central, checked against PLANTUML_SHA256;
#   - Java 17 or later;
#   - Graphviz `dot`.
#
# Usage: sh scripts/diagrams.sh [name ...]   # with no names, renders every diagram
# Overrides: PLANTUML_JAR, JAVA, GRAPHVIZ_DOT.

set -eu

PLANTUML_VERSION="1.2026.10"
PLANTUML_SHA256="b0387a5d8edf062a288017fa1b52aa1774ae6f7e90705194eaecff5ab8b80662"
PLANTUML_URL="https://repo1.maven.org/maven2/net/sourceforge/plantuml/plantuml-mit/${PLANTUML_VERSION}/plantuml-mit-${PLANTUML_VERSION}.jar"
MIN_JAVA=17

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DIR="$ROOT/docs/architecture"
JAR="${PLANTUML_JAR:-$HOME/.cache/plantuml/plantuml-mit-${PLANTUML_VERSION}.jar}"
JAVA="${JAVA:-java}"

fail() {
  printf '%s\n' "$@" >&2
  exit 1
}

setup_text() {
  fail "$1" "" \
    "To set up the PlantUML jar (a dev tool, never committed):" \
    "  mkdir -p \"\$HOME/.cache/plantuml\"" \
    "  curl -fL -o \"\$HOME/.cache/plantuml/plantuml-mit-${PLANTUML_VERSION}.jar\" \\" \
    "    ${PLANTUML_URL}" \
    "Its SHA-256 must be ${PLANTUML_SHA256}." \
    "Or set PLANTUML_JAR to a copy you already have."
}

[ -f "$JAR" ] || setup_text "The PlantUML jar is missing: $JAR"

if command -v sha256sum >/dev/null 2>&1; then
  actual="$(sha256sum "$JAR" | cut -d' ' -f1)"
else
  actual="$(shasum -a 256 "$JAR" | cut -d' ' -f1)"
fi
[ "$actual" = "$PLANTUML_SHA256" ] ||
  setup_text "The PlantUML jar's SHA-256 is $actual, not the pinned ${PLANTUML_SHA256}: $JAR"

command -v "$JAVA" >/dev/null 2>&1 || fail "Java ${MIN_JAVA} or later is needed. Install it, or set JAVA to its java binary."
java_major="$("$JAVA" -version 2>&1 | sed -n 's/.*version "\([0-9]*\).*/\1/p' | head -n 1)"
[ -n "$java_major" ] && [ "$java_major" -ge "$MIN_JAVA" ] ||
  fail "Java ${MIN_JAVA} or later is needed, and $JAVA is version ${java_major:-unknown}. Set JAVA to a newer java binary."

DOT="${GRAPHVIZ_DOT:-$(command -v dot || true)}"
[ -n "$DOT" ] && [ -x "$DOT" ] || fail "Graphviz dot is needed. Install Graphviz, or set GRAPHVIZ_DOT to the dot binary."

if [ "$#" -gt 0 ]; then
  files=""
  for name in "$@"; do
    [ -f "$DIR/$name.puml" ] || fail "No diagram named $name in docs/architecture/."
    files="$files $DIR/$name.puml"
  done
else
  files="$(ls "$DIR"/*.puml)"
fi

# ALLOWLIST lets PlantUML read files only under docs/architecture/, and no URLs.
# -nometadata keeps the source out of the SVG, so output is the same on every run.
# shellcheck disable=SC2086
"$JAVA" -Djava.awt.headless=true \
  -DPLANTUML_SECURITY_PROFILE=ALLOWLIST \
  -Dplantuml.allowlist.path="$DIR" \
  -jar "$JAR" -graphvizdot "$DOT" -charset UTF-8 -nometadata -failfast2 -tsvg $files

# Give each SVG a <title> from its diagram's title line, as alternative text
# for screen readers (and biome's noSvgWithoutTitle rule), and a font
# fallback for machines without Helvetica, which PlantUML measured text with.
for file in $files; do
  svg="${file%.puml}.svg"
  title="$(sed -n 's/^title //p' "$file" | head -n 1)"
  [ -n "$title" ] || fail "$file has no title line, which its SVG needs as alternative text."
  TITLE="$title" perl -0pi -e '
    my $t = $ENV{TITLE};
    $t =~ s/&/&amp;/g; $t =~ s/</&lt;/g; $t =~ s/>/&gt;/g;
    s{<title>.*?</title>}{}s;
    s{font-family="Helvetica"}{font-family="Helvetica, Arial, sans-serif"}g;
    s{(<svg[^>]*>)}{$1<title>$t</title>};
  ' "$svg"
done

printf 'Rendered %s diagram(s) in docs/architecture/.\n' "$(printf '%s\n' $files | wc -l | tr -d ' ')"
