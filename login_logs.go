package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"
)

// loginLogEntry intentionally stores only the fields required by the settings UI.
// It never contains credentials, cookies, or session tokens.
type loginLogEntry struct {
	Time      string `json:"time"`
	IP        string `json:"ip"`
	UserAgent string `json:"user_agent"`
	Success   bool   `json:"success"`
	Reason    string `json:"reason"`
}

type loginLogStore struct {
	mu                sync.RWMutex
	entries           []loginLogEntry // newest first
	limit             int
	recentNoisyEvents map[string]time.Time // exact IP retained in memory only
	lastNoisyCleanup  time.Time
}

func newLoginLogStore(limit int) (*loginLogStore, error) {
	if limit < minLoginLogLimit || limit > maxLoginLogLimit {
		limit = defaultLoginLogLimit
	}
	store := &loginLogStore{limit: limit, entries: []loginLogEntry{}, recentNoisyEvents: make(map[string]time.Time)}
	data, err := os.ReadFile(loginLogsPath)
	if errors.Is(err, os.ErrNotExist) {
		return store, nil
	}
	if err != nil {
		return nil, err
	}
	if err := json.Unmarshal(data, &store.entries); err != nil {
		return nil, fmt.Errorf("login-logs.json 解析失败: %w", err)
	}
	if store.entries == nil {
		store.entries = []loginLogEntry{}
	}
	if len(store.entries) > limit {
		store.entries = store.entries[:limit]
		if err := store.persistLocked(store.entries); err != nil {
			return nil, err
		}
	}
	return store, nil
}

func (s *loginLogStore) append(entry loginLogEntry) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.limit <= 0 {
		return nil
	}
	now := time.Now()
	rawIP := strings.TrimSpace(entry.IP)
	dedupeKey := ""
	if noisyLoginReason(entry.Reason) && rawIP != "" {
		dedupeKey = entry.Reason + "\x00" + rawIP
		if last, ok := s.recentNoisyEvents[dedupeKey]; ok && now.Sub(last) < time.Minute {
			return nil
		}
	}
	entry.IP = minimizeLogIP(rawIP)
	entry.UserAgent = trimLogUserAgent(entry.UserAgent, 256)
	entry.Reason = trimLogValue(entry.Reason, 48)
	if entry.Time == "" {
		entry.Time = now.UTC().Format(time.RFC3339)
	}
	next := make([]loginLogEntry, 0, min(len(s.entries)+1, s.limit))
	next = append(next, entry)
	for _, old := range s.entries {
		if len(next) >= s.limit {
			break
		}
		next = append(next, old)
	}
	if err := s.persistLocked(next); err != nil {
		return err
	}
	s.entries = next
	if dedupeKey != "" {
		if s.recentNoisyEvents == nil {
			s.recentNoisyEvents = make(map[string]time.Time)
		}
		if len(s.recentNoisyEvents) >= maxLoginLimiterIPs && now.Sub(s.lastNoisyCleanup) >= time.Minute {
			for key, timestamp := range s.recentNoisyEvents {
				if now.Sub(timestamp) >= time.Minute {
					delete(s.recentNoisyEvents, key)
				}
			}
			s.lastNoisyCleanup = now
		}
		if _, exists := s.recentNoisyEvents[dedupeKey]; exists || len(s.recentNoisyEvents) < maxLoginLimiterIPs {
			s.recentNoisyEvents[dedupeKey] = now
		}
	}
	return nil
}

func (s *loginLogStore) setLimit(limit int) error {
	if limit < minLoginLogLimit || limit > maxLoginLogLimit {
		return fmt.Errorf("login_log_limit 必须是 1–1000 的整数")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	next := s.entries
	if len(next) > limit {
		next = append([]loginLogEntry(nil), next[:limit]...)
	}
	s.entries = next
	s.limit = limit
	return s.persistLocked(next)
}

func (s *loginLogStore) list() []loginLogEntry {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return append([]loginLogEntry(nil), s.entries...)
}

func (s *loginLogStore) persistLocked(entries []loginLogEntry) error {
	data, err := json.MarshalIndent(entries, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	return atomicWrite(loginLogsPath, data)
}

func trimLogValue(value string, maxBytes int) string {
	value = strings.TrimSpace(strings.ToValidUTF8(value, ""))
	if len(value) <= maxBytes {
		return value
	}
	for len(value) > maxBytes {
		_, size := utf8.DecodeLastRuneInString(value)
		value = value[:len(value)-size]
	}
	return value
}

func trimLogUserAgent(value string, maxBytes int) string {
	var b strings.Builder
	for _, r := range strings.ToValidUTF8(value, "") {
		if unicode.IsControl(r) {
			continue
		}
		if b.Len()+utf8.RuneLen(r) > maxBytes {
			break
		}
		b.WriteRune(r)
	}
	return strings.TrimSpace(b.String())
}

// Repeated malformed or already-blocked requests are collapsed for one minute per
// exact client IP and reason. This keeps disk fsyncs from becoming a login-flood
// amplification point while preserving the first useful event in the log.
func noisyLoginReason(reason string) bool {
	switch reason {
	case "rate_limited", "invalid_request", "challenge_required", "invalid_challenge", "system_busy":
		return true
	default:
		return false
	}
}

// Login records retain only the client network prefix (IPv4 /24, IPv6 /64).
func minimizeLogIP(value string) string {
	ip := net.ParseIP(strings.TrimSpace(value))
	if ip == nil {
		return ""
	}
	if v4 := ip.To4(); v4 != nil {
		return v4.Mask(net.CIDRMask(24, 32)).String() + "/24"
	}
	return ip.Mask(net.CIDRMask(64, 128)).String() + "/64"
}

func (s *store) ensureLoginLogs() *loginLogStore {
	s.loginLogsOnce.Do(func() {
		if s.loginLogs == nil {
			limit := s.config().LoginLogLimit
			logs, err := newLoginLogStore(limit)
			if err != nil {
				log.Printf("加载登录日志失败: %v", err)
				logs = &loginLogStore{limit: limit, entries: []loginLogEntry{}}
			}
			s.loginLogs = logs
		}
	})
	return s.loginLogs
}

func (s *server) recordLoginLog(r *http.Request, success bool, reason string) {
	ua := strings.TrimSpace(r.UserAgent())
	if ua == "" {
		ua = "unknown"
	}
	if err := s.store.ensureLoginLogs().append(loginLogEntry{
		Time: time.Now().UTC().Format(time.RFC3339), IP: s.clientIP(r),
		UserAgent: ua, Success: success, Reason: reason,
	}); err != nil {
		// Logging failures must not turn login success into failure or reveal internals.
		log.Printf("写入登录日志失败: %v", err)
	}
}

func (s *server) handleLoginLogs(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", http.MethodGet)
		writeError(w, http.StatusMethodNotAllowed, "请求方法不允许")
		return
	}
	// Login history is sensitive even when the site's navigation is configured public.
	if !s.store.config().PasswordEnabled {
		writeError(w, http.StatusUnauthorized, "需要启用访问密码")
		return
	}
	if _, _, ok := s.authenticate(w, r); !ok {
		writeError(w, http.StatusUnauthorized, "需要登录")
		return
	}
	writeJSON(w, http.StatusOK, struct {
		Logs []loginLogEntry `json:"logs"`
	}{Logs: s.store.ensureLoginLogs().list()})
}
