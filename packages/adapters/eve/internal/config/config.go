package config

import (
	"cmp"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
)

// Config holds the Eve application configuration
type Config struct {
	AppDir        string
	EveDBPath     string
	QueueDBPath   string
	ConfigPath    string
	GeminiAPIKey  string
	AnalysisModel string
	EmbedModel    string
	AnalysisRPM   int
	EmbedRPM      int
}

// FileConfig represents the JSON structure of config.json
type FileConfig struct {
	GeminiAPIKey  string `json:"gemini_api_key,omitempty"`
	AnalysisModel string `json:"analysis_model,omitempty"`
	EmbedModel    string `json:"embed_model,omitempty"`
	AnalysisRPM   int    `json:"analysis_rpm,omitempty"`
	EmbedRPM      int    `json:"embed_rpm,omitempty"`
}

// GetAppDir returns the Eve application directory for the current OS
func GetAppDir() string {
	switch runtime.GOOS {
	case "darwin":
		home, _ := os.UserHomeDir()
		return filepath.Join(home, "Library", "Application Support", "Eve")
	case "linux":
		home, _ := os.UserHomeDir()
		return filepath.Join(home, ".local", "share", "eve")
	case "windows":
		appData := os.Getenv("APPDATA")
		if appData == "" {
			home, _ := os.UserHomeDir()
			appData = filepath.Join(home, "AppData", "Roaming")
		}
		return filepath.Join(appData, "Eve")
	default:
		home, _ := os.UserHomeDir()
		return filepath.Join(home, ".eve")
	}
}

// Load returns a Config instance with env overrides and defaults
// Precedence: env vars > config.json > defaults
func Load() *Config {
	appDir := GetAppDir()
	configPath := filepath.Join(appDir, "config.json")

	// Start with defaults
	// NOTE: Model IDs must match Google Gemini API v1beta ListModels output.
	// You can always override these with:
	// - EVE_GEMINI_ANALYSIS_MODEL
	// - EVE_GEMINI_EMBED_MODEL
	const defaultAnalysisModel = "gemini-3-flash-preview"
	const defaultEmbedModel = "gemini-embedding-001"
	// RPM defaults:
	// 0 = auto (recommended). When unset, Eve empirically probes the safe RPM using 429/timeout signals.
	rate := func(key string, fallback int) int {
		if n, err := strconv.Atoi(os.Getenv(key)); err == nil && n >= 0 {
			return n
		}
		return max(0, fallback)
	}

	// Load from config.json if it exists
	fileCfg := loadFileConfig(configPath)
	if fileCfg == nil {
		fileCfg = &FileConfig{}
	}

	// Env vars override everything
	geminiAPIKey := cmp.Or(os.Getenv("GEMINI_API_KEY"), fileCfg.GeminiAPIKey)
	analysisModel := cmp.Or(os.Getenv("EVE_GEMINI_ANALYSIS_MODEL"), fileCfg.AnalysisModel, defaultAnalysisModel)
	embedModel := cmp.Or(os.Getenv("EVE_GEMINI_EMBED_MODEL"), fileCfg.EmbedModel, defaultEmbedModel)
	analysisRPM := rate("EVE_GEMINI_ANALYSIS_RPM", fileCfg.AnalysisRPM)
	embedRPM := rate("EVE_GEMINI_EMBED_RPM", fileCfg.EmbedRPM)

	cfg := &Config{
		AppDir:        appDir,
		EveDBPath:     filepath.Join(appDir, "eve.db"),
		QueueDBPath:   filepath.Join(appDir, "eve-queue.db"),
		ConfigPath:    configPath,
		GeminiAPIKey:  geminiAPIKey,
		AnalysisModel: analysisModel,
		EmbedModel:    embedModel,
		AnalysisRPM:   analysisRPM,
		EmbedRPM:      embedRPM,
	}

	return cfg
}

// loadFileConfig reads and parses config.json if it exists
func loadFileConfig(path string) *FileConfig {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil
	}

	var fc FileConfig
	if err := json.Unmarshal(data, &fc); err != nil {
		return nil
	}

	return &fc
}
