package server

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

const TailnetUserHeader = "tailscale-user-login"

// AppVersion is the fallback version string, overridable at build time via:
// -ldflags "-X github.com/danielwijaya93/quartz-mail/internal/server.AppVersion=..."
var AppVersion = "1.3.0"

type ContactAlias struct {
	Shorthand string `json:"shorthand"`
	Email     string `json:"email"`
	Label     string `json:"label,omitempty"`
	Color     string `json:"color,omitempty"`
}

type ClientConfig struct {
	AccountEmail  string         `json:"accountEmail"`
	DefaultDomain string         `json:"defaultDomain"`
	BasePath      string         `json:"basePath"`
	Aliases       []ContactAlias `json:"aliases"`
}

type ServerConfig struct {
	Port                   int
	Host                   string
	BasePath               string
	StalwartInternalURL    string
	JmapUsername           string
	JmapPassword           string
	AllowedTailnetUsers    []string
	TailnetUserHeader      string
	DefaultDomain          string
	Aliases                []ContactAlias
	ClientDistDir          string
	StatusSocketPath       string
	StatusSocketAllowedUID int
	StatusToken            string
	StateDir               string
}

type CLIFlags struct {
	Host                   string
	Port                   string
	BasePath               string
	StalwartURL            string
	Username               string
	PasswordFile           string
	AllowedTailnetUsers    string
	DefaultDomain          string
	Aliases                string
	StatusSocket           string
	StatusSocketAllowedUID string
	StatusTokenFile        string
	Help                   bool
	Version                bool
	// Track explicit presence so --base-path="" overrides BASE_PATH.
	hasBasePath            bool
	hasAllowedTailnetUsers bool
}

var defaultAliases = []ContactAlias{
	{Shorthand: "quartz", Email: "quartz@example.com", Label: "Quartz", Color: "#6366f1"},
	{Shorthand: "me", Email: "user@example.com", Label: "me", Color: "#10b981"},
}

type aliasStyle struct {
	Label string
	Color string
}

var knownAliasStyles = map[string]aliasStyle{
	"quartz":  {Label: "Quartz", Color: "#6366f1"},
	"agy":     {Label: "Agy", Color: "#f59e0b"},
	"macmini": {Label: "Mac Mini", Color: "#0ea5e9"},
	"me":      {Label: "me", Color: "#10b981"},
}

func ParseAllowedTailnetUsers(raw string) []string {
	if strings.TrimSpace(raw) == "" {
		return []string{}
	}
	seen := make(map[string]struct{})
	out := make([]string, 0)
	for _, part := range strings.Split(raw, ",") {
		user := strings.ToLower(strings.TrimSpace(part))
		if user == "" {
			continue
		}
		if _, ok := seen[user]; ok {
			continue
		}
		seen[user] = struct{}{}
		out = append(out, user)
	}
	return out
}

func NormalizeBasePath(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || trimmed == "/" {
		return ""
	}
	return "/" + strings.Trim(trimmed, "/")
}

func ParseAliases(raw, accountEmail, defaultDomain string) []ContactAlias {
	if strings.TrimSpace(raw) == "" {
		out := make([]ContactAlias, len(defaultAliases))
		for i, a := range defaultAliases {
			if a.Shorthand == "me" {
				a.Email = accountEmail
			} else {
				a.Email = a.Shorthand + "@" + defaultDomain
			}
			out[i] = a
		}
		return out
	}

	var parsed []ContactAlias
	if err := json.Unmarshal([]byte(raw), &parsed); err == nil {
		if parsed == nil {
			return defaultAliases
		}
		out := make([]ContactAlias, 0, len(parsed))
		for _, item := range parsed {
			shorthand := strings.ToLower(strings.TrimSpace(item.Shorthand))
			email := strings.ToLower(strings.TrimSpace(item.Email))
			if shorthand == "" || email == "" {
				continue
			}
			label := strings.TrimSpace(item.Label)
			if label == "" {
				label = strings.TrimSpace(item.Shorthand)
			}
			out = append(out, ContactAlias{
				Shorthand: shorthand,
				Email:     email,
				Label:     label,
				Color:     strings.TrimSpace(item.Color),
			})
		}
		return out
	}

	out := make([]ContactAlias, 0)
	for _, pair := range strings.Split(raw, ",") {
		pair = strings.TrimSpace(pair)
		if pair == "" {
			continue
		}
		shortRaw, emailRaw, hasColon := strings.Cut(pair, ":")
		shorthand := strings.ToLower(strings.TrimSpace(shortRaw))
		if shorthand == "" {
			continue
		}
		var email string
		if hasColon && strings.TrimSpace(emailRaw) != "" {
			email = strings.ToLower(strings.TrimSpace(emailRaw))
		} else if !hasColon {
			email = strings.ToLower(shorthand + "@" + defaultDomain)
		} else {
			continue
		}
		style, ok := knownAliasStyles[shorthand]
		label := shorthand
		color := ""
		if ok {
			label = style.Label
			color = style.Color
		}
		out = append(out, ContactAlias{
			Shorthand: shorthand,
			Email:     email,
			Label:     label,
			Color:     color,
		})
	}
	return out
}

func ParseCLIArgs(args []string) (CLIFlags, error) {
	var flags CLIFlags
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if arg == "-h" || arg == "--help" {
			flags.Help = true
			continue
		}
		if arg == "-v" || arg == "--version" {
			flags.Version = true
			continue
		}
		if !strings.HasPrefix(arg, "--") {
			return CLIFlags{}, fmt.Errorf("unknown argument: %s", arg)
		}
		body := arg[2:]
		key, val, hasEq := strings.Cut(body, "=")
		switch key {
		case "host", "port", "base-path", "stalwart-url", "jmap-url",
			"username", "password-file", "default-domain", "aliases", "allowed-tailnet-users",
			"status-socket", "status-socket-allowed-uid", "status-token-file":
		default:
			return CLIFlags{}, fmt.Errorf("unknown flag: --%s", key)
		}
		if !hasEq {
			if i+1 >= len(args) {
				return CLIFlags{}, fmt.Errorf("missing value for flag: --%s", key)
			}
			i++
			val = args[i]
		}
		switch key {
		case "host":
			flags.Host = val
		case "port":
			flags.Port = val
		case "base-path":
			flags.BasePath = val
			flags.hasBasePath = true
		case "stalwart-url", "jmap-url":
			flags.StalwartURL = val
		case "username":
			flags.Username = val
		case "password-file":
			flags.PasswordFile = val
		case "default-domain":
			flags.DefaultDomain = val
		case "aliases":
			flags.Aliases = val
		case "allowed-tailnet-users":
			flags.AllowedTailnetUsers = val
			flags.hasAllowedTailnetUsers = true
		case "status-socket":
			flags.StatusSocket = val
		case "status-socket-allowed-uid":
			flags.StatusSocketAllowedUID = val
		case "status-token-file":
			flags.StatusTokenFile = val
		}
	}
	return flags, nil
}

func FormatHelpText() string {
	return fmt.Sprintf(`quartz-mail v%s — Modern Gmail-style JMAP webmail for Stalwart

Usage:
  quartz-mail [options]

Options:
  --host <addr>             Bind address (default: HOST or 127.0.0.1)
  --port <num>              Listen port (default: PORT or 8505)
  --base-path <path>        URL base path (default: BASE_PATH or /mail)
  --stalwart-url <url>      Upstream JMAP server URL (default: STALWART_INTERNAL_URL or http://127.0.0.1:8080)
  --username <email>        JMAP account email (default: QUARTZ_MAIL_USERNAME; required in practice - set it explicitly)
  --password-file <path>    Path to 0600 password file (default: QUARTZ_MAIL_PASSWORD_FILE)
  --default-domain <dom>    Default shorthand domain (default: domain of --username)
  --aliases <spec>          JSON array or comma-separated short:email aliases
  --allowed-tailnet-users   Comma-separated Tailscale logins allowed to use the BFF (default: QUARTZ_MAIL_ALLOWED_TAILNET_USERS; empty = tailnet-auto, any tailnet device can act as --username)
  -v, --version             Print version and exit
  -h, --help                Show this help and exit
`, AppVersion)
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if v != "" {
			return v
		}
	}
	return ""
}

// LoadConfig parses CLI args and environment variables into a ServerConfig.
// If exitOK is true, --version or --help was requested and handled.
func LoadConfig(args []string) (cfg ServerConfig, exitOK bool, err error) {
	cli, parseFlagsErr := ParseCLIArgs(args)
	if parseFlagsErr != nil {
		return ServerConfig{}, false, parseFlagsErr
	}
	if cli.Version {
		fmt.Println(AppVersion)
		return ServerConfig{}, true, nil
	}
	if cli.Help {
		fmt.Print(FormatHelpText())
		return ServerConfig{}, true, nil
	}

	portStr := firstNonEmpty(cli.Port, os.Getenv("PORT"), "8505")
	port, parseErr := strconv.Atoi(portStr)
	if parseErr != nil || port < 1 || port > 65535 {
		return ServerConfig{}, false, fmt.Errorf("invalid port %q: must be an integer between 1 and 65535", portStr)
	}

	host := firstNonEmpty(cli.Host, os.Getenv("HOST"), "127.0.0.1")

	rawBasePath := "/mail"
	if cli.hasBasePath {
		rawBasePath = cli.BasePath
	} else if envBP, ok := os.LookupEnv("BASE_PATH"); ok {
		rawBasePath = envBP
	}
	basePath := NormalizeBasePath(rawBasePath)

	stalwartURL := strings.TrimRight(
		firstNonEmpty(cli.StalwartURL, os.Getenv("STALWART_INTERNAL_URL"), "http://127.0.0.1:8080"),
		"/",
	)
	jmapUsername := strings.TrimSpace(
		firstNonEmpty(cli.Username, os.Getenv("QUARTZ_MAIL_USERNAME")),
	)
	if jmapUsername == "" {
		return ServerConfig{}, false, fmt.Errorf(
			"Missing JMAP username: pass --username <email> or set QUARTZ_MAIL_USERNAME.",
		)
	}

	inferredDomain := "example.com"
	if _, dom, ok := strings.Cut(jmapUsername, "@"); ok && dom != "" {
		inferredDomain = dom
	}
	defaultDomain := strings.TrimSpace(
		firstNonEmpty(cli.DefaultDomain, os.Getenv("QUARTZ_MAIL_DEFAULT_DOMAIN"), inferredDomain),
	)

	jmapPassword := strings.TrimSpace(os.Getenv("QUARTZ_MAIL_PASSWORD"))
	if jmapPassword != "" {
		fmt.Fprintln(os.Stderr, "WARNING: QUARTZ_MAIL_PASSWORD is set in the environment. Prefer a 0600 password file (--password-file / QUARTZ_MAIL_PASSWORD_FILE) so the secret does not leak via process listings or unit files.")
	}

	passwordFile := strings.TrimSpace(firstNonEmpty(cli.PasswordFile, os.Getenv("QUARTZ_MAIL_PASSWORD_FILE")))
	if jmapPassword == "" && passwordFile != "" {
		info, statErr := os.Stat(passwordFile)
		if statErr != nil {
			return ServerConfig{}, false, fmt.Errorf("failed to stat password file %s: %w", passwordFile, statErr)
		}
		perm := info.Mode().Perm()
		if (perm & 0o077) != 0 {
			return ServerConfig{}, false, fmt.Errorf(
				"Password file %s has loose permissions (%03o); run: chmod 600 %s",
				passwordFile, perm, passwordFile,
			)
		}
		raw, readErr := os.ReadFile(passwordFile)
		if readErr != nil {
			return ServerConfig{}, false, fmt.Errorf("failed to read password file %s: %w", passwordFile, readErr)
		}
		jmapPassword = strings.TrimSpace(string(raw))
	}

	if jmapPassword == "" {
		return ServerConfig{}, false, fmt.Errorf(
			"Missing JMAP password: pass --password-file <path> or set QUARTZ_MAIL_PASSWORD_FILE (0600) or QUARTZ_MAIL_PASSWORD.",
		)
	}

	allowedRaw := os.Getenv("QUARTZ_MAIL_ALLOWED_TAILNET_USERS")
	if cli.hasAllowedTailnetUsers {
		allowedRaw = cli.AllowedTailnetUsers
	}

	aliasesRaw := firstNonEmpty(cli.Aliases, os.Getenv("QUARTZ_MAIL_ALIASES"))
	aliases := ParseAliases(aliasesRaw, jmapUsername, defaultDomain)

	statusSocket := strings.TrimSpace(firstNonEmpty(cli.StatusSocket, os.Getenv("QUARTZ_MAIL_STATUS_SOCKET")))
	statusAllowedUID := -1
	if rawUID := strings.TrimSpace(firstNonEmpty(cli.StatusSocketAllowedUID, os.Getenv("QUARTZ_MAIL_STATUS_SOCKET_ALLOWED_UID"))); rawUID != "" {
		uid, uidErr := strconv.Atoi(rawUID)
		if uidErr != nil || uid < 0 {
			return ServerConfig{}, false, fmt.Errorf("invalid --status-socket-allowed-uid %q", rawUID)
		}
		statusAllowedUID = uid
	}

	statusTokenFile := strings.TrimSpace(firstNonEmpty(cli.StatusTokenFile, os.Getenv("QUARTZ_MAIL_STATUS_TOKEN_FILE")))
	statusToken := ""
	if statusTokenFile != "" {
		info, statErr := os.Stat(statusTokenFile)
		if statErr != nil {
			return ServerConfig{}, false, fmt.Errorf("failed to stat status token file %s: %w", statusTokenFile, statErr)
		}
		if perm := info.Mode().Perm(); (perm & 0o077) != 0 {
			return ServerConfig{}, false, fmt.Errorf(
				"Status token file %s has loose permissions (%03o); run: chmod 600 %s",
				statusTokenFile, perm, statusTokenFile,
			)
		}
		raw, readErr := os.ReadFile(statusTokenFile)
		if readErr != nil {
			return ServerConfig{}, false, fmt.Errorf("failed to read status token file %s: %w", statusTokenFile, readErr)
		}
		statusToken = strings.TrimSpace(string(raw))
	}

	clientDistDir := firstNonEmpty(os.Getenv("CLIENT_DIST_DIR"), "dist/client")
	if abs, absErr := filepath.Abs(clientDistDir); absErr == nil {
		clientDistDir = abs
	}

	return ServerConfig{
		Port:                   port,
		Host:                   host,
		BasePath:               basePath,
		StalwartInternalURL:    stalwartURL,
		JmapUsername:           jmapUsername,
		JmapPassword:           jmapPassword,
		AllowedTailnetUsers:    ParseAllowedTailnetUsers(allowedRaw),
		TailnetUserHeader:      TailnetUserHeader,
		DefaultDomain:          defaultDomain,
		Aliases:                aliases,
		ClientDistDir:          clientDistDir,
		StatusSocketPath:       statusSocket,
		StatusSocketAllowedUID: statusAllowedUID,
		StatusToken:            statusToken,
		StateDir:               strings.TrimSpace(os.Getenv("QUARTZ_MAIL_STATE_DIR")),
	}, false, nil
}
