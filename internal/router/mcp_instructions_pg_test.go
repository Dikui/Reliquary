package router

import (
	"io/fs"
	"path"
	"regexp"
	"strings"
	"testing"
	"unicode/utf8"

	"reliquary/skills"

	"github.com/stretchr/testify/require"
	"gopkg.in/yaml.v3"
)

const mcpDeprecatedTerms = `文章|本人文档|用户文档|整理结果|摘要加链接|event、opinion`

func TestMCPSkillInstructions(t *testing.T) {
	rules, err := skills.Files.ReadFile("reliquary/rules.md")
	require.NoError(t, err)
	require.True(t, utf8.Valid(rules))
	require.NotEmpty(t, strings.TrimSpace(string(rules)))
	// Every entry sends the rules with each request (handshake instructions, or Pi's system prompt), so keep them short.
	require.LessOrEqual(t, utf8.RuneCount(rules), 1600)
	require.NotRegexp(t, mcpDeprecatedTerms, string(rules))

	entrypoint, err := skills.Files.ReadFile("reliquary/SKILL.md")
	require.NoError(t, err)
	require.True(t, utf8.Valid(entrypoint))
	frontmatter, ok := strings.CutPrefix(string(entrypoint), "---\n")
	require.True(t, ok, "SKILL.md must start with YAML frontmatter")
	frontmatter, body, ok := strings.Cut(frontmatter, "\n---\n")
	require.True(t, ok, "SKILL.md frontmatter must have a closing delimiter")
	var metadata struct {
		Name        string `yaml:"name"`
		Description string `yaml:"description"`
		Metadata    struct {
			TestedAgainst string `yaml:"tested_against"`
		} `yaml:"metadata"`
	}
	require.NoError(t, yaml.Unmarshal([]byte(frontmatter), &metadata))
	require.Equal(t, "reliquary", metadata.Name)
	require.Regexp(t, `^[a-z0-9]+(-[a-z0-9]+)*$`, metadata.Name)
	require.LessOrEqual(t, len(metadata.Name), 64)
	require.NotEmpty(t, strings.TrimSpace(metadata.Description))
	require.LessOrEqual(t, utf8.RuneCountInString(metadata.Description), 1024)
	require.Regexp(t, `^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?(\+[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$`, metadata.Metadata.TestedAgainst)
	require.Less(t, strings.Count(strings.TrimSpace(body), "\n")+1, 200)
	for _, match := range regexp.MustCompile(`\[[^\]]+\]\(([^)]+)\)`).FindAllStringSubmatch(body, -1) {
		target, _, _ := strings.Cut(match[1], "#")
		if strings.Contains(target, "://") || target == "" {
			continue
		}
		_, err := fs.Stat(skills.Files, path.Join("reliquary", target))
		require.NoError(t, err, "SKILL.md reference %s must exist", match[1])
	}

	f := newMCPFixture(t)
	for _, version := range []string{"2025-06-18", "2025-11-25"} {
		t.Run(version, func(t *testing.T) {
			client := f.connect(t, version)
			result := client.InitializeResult()
			require.NotNil(t, result)
			require.Equal(t, version, result.ProtocolVersion)
			require.Equal(t, string(rules), result.Instructions)
			require.NotRegexp(t, mcpDeprecatedTerms, result.Instructions)
		})
	}
}
