package deviceadapter

import (
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

func TestSanitizeToken(t *testing.T) {
	for input, want := range map[string]string{
		"":            "default",
		" ._- ":       "default",
		"  A_B.c/9  ": "a_b.c-9",
		"A☃B":         "a-b",
		"one  two":    "one--two",
	} {
		if got := sanitizeToken(input); got != want {
			t.Errorf("sanitizeToken(%q) = %q, want %q", input, got, want)
		}
	}
}

// The native apps share no build tool. Check every literal application RPC and
// the complete serialized parameter types without needing either platform SDK.
// Subset sent by mobile from Nex src/capabilities at e0cf68b4138d:
// chat/index, agents/sessions/{history,list}, agents/list, config, runtime-health.
func TestMobileRPCContracts(t *testing.T) {
	type contract struct {
		params, fields string
		android, ios   int
	}
	want := map[string]contract{
		"chat.snapshot":           {"SnapshotParams", "include_child_lanes:Bool", 1, 1},
		"chat.send":               {"SendParams", "lane_id:String message:String thinking:String idempotency_key:String attachments:Array?", 1, 1},
		"chat.abort":              {"AbortParams", "lane_id:String", 1, 1},
		"agents.sessions.history": {"HistoryParams", "session_id:String", 1, 1},
		"agents.sessions.list":    {"ListParams", "limit:Int?", 1, 1},
		"runtime.health":          {"", "", 1, 3},
		"config.get":              {"", "", 2, 2},
		"agents.list":             {"", "", 0, 1},
	}
	call := regexp.MustCompile(`\brequest\(\s*(?:method:\s*)?"([^"]+)"\s*,\s*(?:paramsJSON:\s*)?`)
	binding := regexp.MustCompile(`(?:val|let) params = (\w+)\(`)
	field := regexp.MustCompile(`(?:val|let) (\w+):\s*([\w<>\[\]?]+)`)
	for _, ext := range []string{".kt", ".swift"} {
		t.Run(ext, func(t *testing.T) {
			expected, seen := map[string]int{}, map[string]int{}
			for method, c := range want {
				n := c.android
				if ext == ".swift" {
					n = c.ios
				}
				if n > 0 {
					expected[method] = n
				}
			}
			err := filepath.WalkDir("../../nexus-mobile", func(path string, d fs.DirEntry, err error) error {
				if err != nil {
					return err
				}
				if d.IsDir() && (d.Name() == "build" || strings.HasPrefix(d.Name(), ".")) {
					return filepath.SkipDir
				}
				if filepath.Ext(path) != ext || !(strings.Contains(path, "/Sources/") || strings.Contains(path, "/src/main/")) {
					return nil
				}
				data, err := os.ReadFile(path)
				if err != nil {
					return err
				}
				src := string(data)
				for _, m := range call.FindAllStringSubmatchIndex(src, -1) {
					method := src[m[2]:m[3]]
					if method == "connect" {
						continue
					} // transport handshake
					seen[method]++
					c, ok := want[method]
					if !ok {
						t.Errorf("%s: unknown method %s", path, method)
						continue
					}
					arg := src[m[1]:]
					if c.params == "" {
						if !strings.HasPrefix(arg, `"{}"`) {
							t.Errorf("%s expected empty object", method)
						}
						continue
					}
					encoder, decl := "json.encodeToString(params)", `data class `+c.params+`\(([^)]*)\)`
					if ext == ".swift" {
						encoder, decl = "self.encode(params)", `struct `+c.params+`: Encodable\s*\{([^}]*)\}`
					}
					assignments := binding.FindAllStringSubmatch(src[:m[0]], -1)
					if !strings.HasPrefix(arg, encoder) || len(assignments) == 0 || assignments[len(assignments)-1][1] != c.params {
						t.Errorf("%s expected encoded %s", method, c.params)
					}
					body := regexp.MustCompile(decl).FindStringSubmatch(src)
					if body == nil {
						t.Fatalf("%s: missing %s", path, c.params)
					}
					var fields []string
					for _, f := range field.FindAllStringSubmatch(body[1], -1) {
						typ := f[2]
						switch typ {
						case "Boolean":
							typ = "Bool"
						case "List<Attachment>?", "[NexusChatAttachmentPayload]?":
							typ = "Array?"
						}
						fields = append(fields, f[1]+":"+typ)
					}
					if strings.Join(fields, " ") != c.fields {
						t.Errorf("%s fields %v, want %s", method, fields, c.fields)
					}
				}
				return nil
			})
			if err != nil {
				t.Fatal(err)
			}
			if !maps.Equal(seen, expected) {
				t.Errorf("RPC sites %v, want %v", seen, expected)
			}
		})
	}
}
