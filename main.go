package main

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"container/heap"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"embed"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"html"
	"io"
	"log"
	"math/bits"
	"mime"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/joho/godotenv"
	"golang.org/x/crypto/argon2"
)

const (
	listenAddrDefault    = "127.0.0.1:8080"
	dataDir              = "./data"
	navigationPath       = "./data/navigation.json"
	navigationJSPath     = "./data/navigation.js"
	configPath           = "./data/config.json"
	sessionsPath         = "./data/sessions.json"
	loginLogsPath        = "./data/login-logs.json"
	cookieName           = "nav_session"
	maxJSONBody          = 1 << 20
	maxLoginBody         = 8 << 10
	maxCategories        = 100
	maxBookmarks         = 200
	maxTextRunes         = 100
	maxDescriptionRunes  = 240
	defaultSiteTitle     = "我的导航"
	maxTitleRunes        = 30
	maxURLBytes          = 2048
	sessionTokenBytes    = 32
	ipFailureLimit       = 5
	loginLockWindow      = 15 * time.Minute
	sessionIDLength      = 12
	sessionWriteDelay    = time.Minute
	maxUserAgentBytes    = 512
	maxSessions          = 64
	maxSiteOrigins       = 32
	minSessionDays       = 1
	maxSessionDays       = 400
	defaultSessionDays   = 7
	defaultLoginLogLimit = 100
	minLoginLogLimit     = 1
	maxLoginLogLimit     = 1000
	maxLoginLimiterIPs   = 4096
	loginQueueSize       = 3
	challengeAfterFail   = 2
	globalChallengeAt    = 3
	challengeDifficulty  = 16
	challengeTTL         = 2 * time.Minute
	maxChallenges        = 128
	staticAssetCache     = "max-age=0, must-revalidate"
	versionedAssetCache  = "public, max-age=31536000, immutable"
)

//go:embed web/*
var webFS embed.FS

type Bookmark struct {
	Name        string `json:"name"`
	URL         string `json:"url"`
	Description string `json:"description,omitempty"`
	Icon        string `json:"icon,omitempty"`
}

type Category struct {
	Name      string     `json:"name"`
	Bookmarks []Bookmark `json:"bookmarks"`
}

type Navigation struct {
	Categories []Category `json:"categories"`
}

type Config struct {
	SessionTimeoutDays int    `json:"session_timeout_days"`
	SiteTitle          string `json:"site_title"`
	PasswordEnabled    bool   `json:"password_enabled"`
	LoginLogLimit      int    `json:"login_log_limit"`
}

type passwordHash struct {
	salt []byte
	hash []byte
}

type sessionRecord struct {
	created   time.Time
	lastUsed  time.Time
	revoked   bool
	SessionID string
	IP        string
	UserAgent string
	tokenHash [32]byte
}

type sessionStore struct {
	mu       sync.RWMutex
	sessions map[string]*sessionRecord
}

type persistedSession struct {
	TokenHash string    `json:"token_hash"`
	SessionID string    `json:"session_id"`
	IP        string    `json:"ip"`
	UserAgent string    `json:"user_agent"`
	Created   time.Time `json:"created"`
	LastUsed  time.Time `json:"last_used"`
	Revoked   bool      `json:"revoked"`
}

type sessionInfo struct {
	SessionID string `json:"session_id"`
	IP        string `json:"ip"`
	UserAgent string `json:"user_agent"`
	LastUsed  string `json:"last_used"`
	IsCurrent bool   `json:"is_current"`
}

type loginAttempt struct {
	failures    int
	lastSeen    time.Time
	lockedUntil time.Time
}

type loginExpiryItem struct {
	ip      string
	expires time.Time
	index   int
}
type loginExpiryHeap struct {
	items   []loginExpiryItem
	indices map[string]int
}

func (h loginExpiryHeap) Len() int           { return len(h.items) }
func (h loginExpiryHeap) Less(i, j int) bool { return h.items[i].expires.Before(h.items[j].expires) }
func (h loginExpiryHeap) Swap(i, j int) {
	h.items[i], h.items[j] = h.items[j], h.items[i]
	h.items[i].index = i
	h.items[j].index = j
	h.indices[h.items[i].ip] = i
	h.indices[h.items[j].ip] = j
}
func (h *loginExpiryHeap) Push(value any) {
	item := value.(loginExpiryItem)
	item.index = len(h.items)
	h.items = append(h.items, item)
	h.indices[item.ip] = item.index
}
func (h *loginExpiryHeap) Pop() any {
	n := len(h.items)
	value := h.items[n-1]
	delete(h.indices, value.ip)
	h.items = h.items[:n-1]
	return value
}

type loginLimiter struct {
	mu                sync.Mutex
	ips               map[string]loginAttempt
	expiry            loginExpiryHeap
	globalFailures    int
	globalWindowStart time.Time
}

type loginChallenge struct {
	token      string
	ip         string
	difficulty int
	expires    time.Time
}

type loginChallengeStore struct {
	mu   sync.Mutex
	byIP map[string]loginChallenge
}

type loginChallengeResponse struct {
	Token      string `json:"token"`
	Difficulty int    `json:"difficulty"`
}

type store struct {
	navMu         sync.RWMutex
	nav           Navigation
	navJSON       []byte
	navGzip       []byte
	navETag       string
	cfgMu         sync.RWMutex
	cfg           Config
	writeMu       sync.Mutex
	loginLogs     *loginLogStore
	loginLogsOnce sync.Once
}

type navigationSnapshot struct {
	data     Navigation
	body     []byte
	gzipBody []byte
	etag     string
}

var errNavigationConflict = errors.New("navigation version conflict")

type server struct {
	store            *store
	password         *passwordHash
	siteOrigins      []string
	trustProxy       bool
	trustedProxyNets []*net.IPNet
	sessions         *sessionStore
	limiter          *loginLimiter
	challenges       *loginChallengeStore
	challengeOnce    sync.Once
	hashMu           sync.Mutex
	loginQueueOnce   sync.Once
	loginSlots       chan struct{}
}

func main() {
	generate := flag.Bool("gen-hash", false, "交互式生成 PASSWORD_HASH（PHC 格式）")
	flag.Parse()
	if *generate {
		if err := generatePasswordHash(); err != nil {
			log.Fatal(err)
		}
		return
	}
	if err := loadEnvFile(); err != nil {
		log.Fatalf("加载 .env 失败: %v", err)
	}
	if err := run(); err != nil {
		log.Fatal(err)
	}
}

func loadEnvFile() error {
	err := godotenv.Load()
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}

func run() error {
	if err := preloadStaticAssets(); err != nil {
		return fmt.Errorf("预加载内嵌静态资源失败: %w", err)
	}
	address := os.Getenv("LISTEN_ADDR")
	if address == "" {
		address = listenAddrDefault
	}
	origins, err := configuredSiteOrigins()
	if err != nil {
		return fmt.Errorf("SITE_ORIGINS 或 SITE_ORIGIN 配置无效: %w", err)
	}
	ph, err := parsePasswordHash(os.Getenv("PASSWORD_HASH"))
	if err != nil {
		return fmt.Errorf("PASSWORD_HASH 配置无效: %w", err)
	}
	st, err := newStore()
	if err != nil {
		return err
	}
	persistedSessions, err := newSessionStore()
	if err != nil {
		return err
	}
	trustedProxyNets, err := parseTrustedProxyCIDRs(os.Getenv("TRUSTED_PROXY_CIDRS"))
	if err != nil {
		return fmt.Errorf("TRUSTED_PROXY_CIDRS 配置无效: %w", err)
	}
	trustProxy := strings.EqualFold(strings.TrimSpace(os.Getenv("TRUST_PROXY")), "true")
	s := &server{
		store:            st,
		password:         ph,
		siteOrigins:      origins,
		trustProxy:       trustProxy,
		trustedProxyNets: trustedProxyNets,
		sessions:         persistedSessions,
		limiter:          &loginLimiter{ips: make(map[string]loginAttempt)},
		challenges:       newLoginChallengeStore(),
	}
	stopCleanup := make(chan struct{})
	defer close(stopCleanup)
	go s.limiter.cleanupLoop(stopCleanup)
	go s.sessionCleanupLoop(stopCleanup)

	handler := s.gzipMiddleware(s.withSecurityHeaders(s.withLogging(s.withCORS(http.HandlerFunc(s.route)))))
	httpServer := &http.Server{
		Addr:              address,
		Handler:           handler,
		ReadTimeout:       10 * time.Second,
		ReadHeaderTimeout: 5 * time.Second,
		WriteTimeout:      15 * time.Second,
		IdleTimeout:       60 * time.Second,
		MaxHeaderBytes:    64 << 10,
	}
	log.Printf("nav server listening on %s", address)
	if err := httpServer.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}

func newStore() (*store, error) {
	if err := os.MkdirAll(dataDir, 0700); err != nil {
		return nil, fmt.Errorf("创建数据目录失败: %w", err)
	}
	st := &store{
		nav: Navigation{Categories: []Category{}},
		cfg: Config{SessionTimeoutDays: 7, SiteTitle: defaultSiteTitle, PasswordEnabled: true, LoginLogLimit: defaultLoginLogLimit},
	}
	data, err := os.ReadFile(navigationPath)
	switch {
	case err == nil:
		if err := json.Unmarshal(data, &st.nav); err != nil {
			return nil, fmt.Errorf("navigation.json 解析失败: %w", err)
		}
		break
	case errors.Is(err, os.ErrNotExist):
		// 首次启动不创建数据文件；第一次保存时再原子写入。
		break
	default:
		return nil, fmt.Errorf("读取 navigation.json 失败: %w", err)
	}
	if err == nil {
		if err := validateNavigation(st.nav); err != nil {
			return nil, fmt.Errorf("navigation.json 内容无效: %w", err)
		}
		normalizeNavigation(&st.nav)
		if err := syncNavigationJS(st.nav); err != nil {
			log.Printf("启动时重建 navigation.js 失败（navigation.json 仍然有效）: %v", err)
		}
	}
	st.publishNavigation(st.nav)

	data, err = os.ReadFile(configPath)
	switch {
	case err == nil:
		var raw struct {
			SessionTimeoutDays *int    `json:"session_timeout_days"`
			SiteTitle          *string `json:"site_title"`
			PasswordEnabled    *bool   `json:"password_enabled"`
			LoginLogLimit      *int    `json:"login_log_limit"`
		}
		if err := json.Unmarshal(data, &raw); err != nil {
			return nil, fmt.Errorf("config.json 解析失败: %w", err)
		}
		if raw.SessionTimeoutDays == nil {
			return nil, errors.New("config.json 缺少 session_timeout_days")
		}
		st.cfg.SessionTimeoutDays = *raw.SessionTimeoutDays
		if raw.SiteTitle != nil {
			st.cfg.SiteTitle = strings.TrimSpace(*raw.SiteTitle)
		}
		if raw.PasswordEnabled != nil {
			st.cfg.PasswordEnabled = *raw.PasswordEnabled
		}
		if raw.LoginLogLimit != nil {
			st.cfg.LoginLogLimit = *raw.LoginLogLimit
		}
		if st.cfg.LoginLogLimit < minLoginLogLimit || st.cfg.LoginLogLimit > maxLoginLogLimit {
			st.cfg.LoginLogLimit = defaultLoginLogLimit
		}
		// 旧版本允许 0（不过期）和最长 3650 天；启动时收敛到安全范围。
		if st.cfg.SessionTimeoutDays < minSessionDays {
			st.cfg.SessionTimeoutDays = defaultSessionDays
		} else if st.cfg.SessionTimeoutDays > maxSessionDays {
			st.cfg.SessionTimeoutDays = maxSessionDays
		}
		if err := validateConfig(st.cfg); err != nil {
			return nil, fmt.Errorf("config.json 内容无效: %w", err)
		}
	case errors.Is(err, os.ErrNotExist):
		break
	default:
		return nil, fmt.Errorf("读取 config.json 失败: %w", err)
	}
	logs, err := newLoginLogStore(st.cfg.LoginLogLimit)
	if err != nil {
		return nil, fmt.Errorf("读取 login-logs.json 失败: %w", err)
	}
	st.loginLogs = logs
	return st, nil
}

func (s *store) navigation() Navigation {
	s.navMu.RLock()
	defer s.navMu.RUnlock()
	return cloneNavigation(s.nav)
}

func cloneNavigation(nav Navigation) Navigation {
	clone := Navigation{Categories: make([]Category, len(nav.Categories))}
	for i, category := range nav.Categories {
		clone.Categories[i] = Category{Name: category.Name, Bookmarks: append([]Bookmark{}, category.Bookmarks...)}
	}
	return clone
}

func makeNavigationSnapshot(nav Navigation) navigationSnapshot {
	// Navigation contains only JSON-safe concrete types. Hash the exact GET bytes.
	body, _ := json.Marshal(nav)
	body = append(body, '\n')
	digest := sha256.Sum256(body)
	// Compress only when the snapshot changes, not on each ARM request.
	var compressed bytes.Buffer
	writer := gzip.NewWriter(&compressed)
	_, _ = writer.Write(body)
	_ = writer.Close()
	var gzipBody []byte
	if compressed.Len() < len(body) {
		gzipBody = compressed.Bytes()
	}
	return navigationSnapshot{data: nav, body: body, gzipBody: gzipBody, etag: `"` + hex.EncodeToString(digest[:]) + `"`}
}

// publishNavigation is called on load or after the canonical disk commit.
func (s *store) publishNavigation(nav Navigation) navigationSnapshot {
	snapshot := makeNavigationSnapshot(nav)
	s.navMu.Lock()
	s.nav, s.navJSON, s.navGzip, s.navETag = nav, snapshot.body, snapshot.gzipBody, snapshot.etag
	s.navMu.Unlock()
	return snapshot
}

func (s *store) navigationSnapshot() navigationSnapshot {
	s.navMu.RLock()
	if s.navJSON != nil {
		defer s.navMu.RUnlock()
		return navigationSnapshot{data: s.nav, body: s.navJSON, gzipBody: s.navGzip, etag: s.navETag}
	}
	s.navMu.RUnlock()
	// Support stores constructed directly in tests; normal startup initializes on load.
	s.navMu.Lock()
	defer s.navMu.Unlock()
	if s.navJSON == nil {
		snapshot := makeNavigationSnapshot(cloneNavigation(s.nav))
		s.nav, s.navJSON, s.navGzip, s.navETag = snapshot.data, snapshot.body, snapshot.gzipBody, snapshot.etag
	}
	return navigationSnapshot{data: s.nav, body: s.navJSON, gzipBody: s.navGzip, etag: s.navETag}
}

func (s *store) config() Config {
	s.cfgMu.RLock()
	cfg := s.cfg
	s.cfgMu.RUnlock()
	if cfg.LoginLogLimit == 0 {
		cfg.LoginLogLimit = defaultLoginLogLimit
	}
	return cfg
}

func (s *store) saveNavigation(nav Navigation) error {
	_, err := s.saveNavigationVersion(nav, "")
	return err
}

func (s *store) saveNavigationVersion(nav Navigation, ifMatch string) (navigationSnapshot, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if ifMatch != "" && !entityTagMatches(ifMatch, s.navigationSnapshot().etag, false) {
		return navigationSnapshot{}, errNavigationConflict
	}
	nav = cloneNavigation(nav)
	normalizeNavigation(&nav)
	if err := validateNavigation(nav); err != nil {
		return navigationSnapshot{}, err
	}
	jsonData, err := json.MarshalIndent(nav, "", "  ")
	if err != nil {
		return navigationSnapshot{}, fmt.Errorf("序列化导航数据失败: %w", err)
	}
	jsonData = append(jsonData, '\n')
	jsData, err := encodeNavigationJS(nav)
	if err != nil {
		return navigationSnapshot{}, err
	}

	jsonWrite, err := stageAtomicWrite(navigationPath, jsonData)
	if err != nil {
		return navigationSnapshot{}, err
	}
	defer jsonWrite.cleanup()
	jsWrite, err := stageAtomicWrite(navigationJSPath, jsData)
	if err != nil {
		return navigationSnapshot{}, err
	}
	defer jsWrite.cleanup()

	// 规范 JSON 是唯一提交点。rename 成功后即使目录同步失败，内存也必须
	// 与磁盘上的新版本一致；只有 rename 之前的失败才能视为保存失败。
	if err := jsonWrite.commit(); err != nil {
		if !jsonWrite.committed {
			return navigationSnapshot{}, err
		}
		log.Printf("navigation.json 已替换，但目录同步失败: %v", err)
	}
	snapshot := s.publishNavigation(nav)

	// 离线 JS 是派生副本。它失败时不能把已经成功的规范保存伪装成失败。
	if err := jsWrite.commit(); err != nil {
		log.Printf("更新 navigation.js 失败（navigation.json 已提交）: %v", err)
	}
	return snapshot, nil
}

func encodeNavigationJS(nav Navigation) ([]byte, error) {
	compact, err := json.Marshal(nav)
	if err != nil {
		return nil, fmt.Errorf("序列化离线数据失败: %w", err)
	}
	data := append([]byte("window.NAV_DATA = "), compact...)
	data = append(data, ';', '\n')
	return data, nil
}

func syncNavigationJS(nav Navigation) error {
	data, err := encodeNavigationJS(nav)
	if err != nil {
		return err
	}
	return atomicWrite(navigationJSPath, data)
}

func (s *store) saveConfig(cfg Config) error {
	if cfg.LoginLogLimit == 0 { // Backward-compatible zero-value Config literals use the default.
		cfg.LoginLogLimit = defaultLoginLogLimit
	}
	if err := validateConfig(cfg); err != nil {
		return err
	}
	data, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := atomicWrite(configPath, data); err != nil {
		return err
	}
	s.cfgMu.Lock()
	s.cfg = cfg
	s.cfgMu.Unlock()
	if err := s.ensureLoginLogs().setLimit(cfg.LoginLogLimit); err != nil {
		log.Printf("裁剪登录日志失败: %v", err)
	}
	return nil
}

type stagedWrite struct {
	target    string
	tmpName   string
	committed bool
}

// stageAtomicWrite 只接受代码中固定的路径。临时文件先写入并 fsync，
// 再通过 commit 执行原子替换。
func stageAtomicWrite(target string, data []byte) (*stagedWrite, error) {
	dir := filepath.Dir(target)
	f, err := os.CreateTemp(dir, "."+filepath.Base(target)+".tmp-*")
	if err != nil {
		return nil, err
	}
	tmpName := f.Name()
	write := &stagedWrite{target: target, tmpName: tmpName}
	success := false
	defer func() {
		_ = f.Close()
		if !success {
			_ = os.Remove(tmpName)
		}
	}()
	if err := f.Chmod(0600); err != nil {
		return nil, err
	}
	if _, err := f.Write(data); err != nil {
		return nil, err
	}
	if err := f.Sync(); err != nil {
		return nil, err
	}
	if err := f.Close(); err != nil {
		return nil, err
	}
	success = true
	return write, nil
}

func (w *stagedWrite) commit() error {
	if w == nil || w.committed {
		return nil
	}
	if err := os.Rename(w.tmpName, w.target); err != nil {
		return err
	}
	w.committed = true
	if err := syncDirectory(filepath.Dir(w.target)); err != nil {
		return err
	}
	return nil
}

func (w *stagedWrite) cleanup() {
	if w == nil || w.committed {
		return
	}
	_ = os.Remove(w.tmpName)
}

// atomicWrite 在单个文件上执行完整的“临时文件 -> fsync -> rename -> 目录 fsync”。
func atomicWrite(target string, data []byte) error {
	write, err := stageAtomicWrite(target, data)
	if err != nil {
		return err
	}
	defer write.cleanup()
	err = write.commit()
	if err != nil {
		if !write.committed {
			return err
		}
		// rename 已经完成，磁盘内容就是新版本。目录同步只影响掉电后的
		// 持久性，不能再让调用方把内存留在旧版本。
		log.Printf("%s 已替换，但目录同步失败: %v", target, err)
	}
	return nil
}

// syncDirectory 让 rename 对断电恢复也具备持久性；Windows 不支持对目录 Sync。
func syncDirectory(dir string) error {
	if runtime.GOOS == "windows" {
		return nil
	}
	d, err := os.Open(dir)
	if err != nil {
		return err
	}
	if err := d.Sync(); err != nil {
		_ = d.Close()
		return err
	}
	return d.Close()
}

func newSessionStore() (*sessionStore, error) {
	store := &sessionStore{sessions: make(map[string]*sessionRecord)}
	if err := os.MkdirAll(dataDir, 0700); err != nil {
		return nil, fmt.Errorf("创建会话数据目录失败: %w", err)
	}
	data, err := os.ReadFile(sessionsPath)
	if errors.Is(err, os.ErrNotExist) {
		return store, nil
	}
	if err != nil {
		return nil, fmt.Errorf("读取 sessions.json 失败: %w", err)
	}
	var persisted []persistedSession
	if err := json.Unmarshal(data, &persisted); err != nil {
		return nil, fmt.Errorf("sessions.json 解析失败: %w", err)
	}
	for _, item := range persisted {
		key := strings.ToLower(item.TokenHash)
		if len(key) != sha256.Size*2 {
			return nil, errors.New("sessions.json 包含无效的 token_hash")
		}
		rawHash, err := hex.DecodeString(key)
		if err != nil || len(rawHash) != sha256.Size {
			return nil, errors.New("sessions.json 包含无效的 token_hash")
		}
		if _, exists := store.sessions[key]; exists {
			return nil, errors.New("sessions.json 包含重复的 token_hash")
		}
		record := &sessionRecord{
			created:   item.Created,
			lastUsed:  item.LastUsed,
			revoked:   item.Revoked,
			SessionID: key[:sessionIDLength],
			IP:        item.IP,
			UserAgent: item.UserAgent,
		}
		copy(record.tokenHash[:], rawHash)
		store.sessions[key] = record
	}
	pruneSessionLimit(store.sessions)
	return store, nil
}

func cloneSessionMap(source map[string]*sessionRecord) map[string]*sessionRecord {
	clone := make(map[string]*sessionRecord, len(source))
	for key, record := range source {
		copied := *record
		clone[key] = &copied
	}
	return clone
}

// writeSessionsLocked 必须由 sessionStore.mu 持有者调用。写入成功后才切换内存 map，
// 避免磁盘保存失败时出现“已撤销但重启后重新出现”的状态。
func (s *sessionStore) writeSessionsLocked(sessions map[string]*sessionRecord) error {
	records := make([]persistedSession, 0, len(sessions))
	for key, record := range sessions {
		records = append(records, persistedSession{
			TokenHash: key,
			SessionID: record.SessionID,
			IP:        record.IP,
			UserAgent: record.UserAgent,
			Created:   record.created,
			LastUsed:  record.lastUsed,
			Revoked:   record.revoked,
		})
	}
	sort.Slice(records, func(i, j int) bool {
		return records[i].TokenHash < records[j].TokenHash
	})
	data, err := json.MarshalIndent(records, "", "  ")
	if err != nil {
		return fmt.Errorf("序列化会话数据失败: %w", err)
	}
	data = append(data, '\n')
	if err := atomicWrite(sessionsPath, data); err != nil {
		return fmt.Errorf("保存会话数据失败: %w", err)
	}
	return nil
}

func (s *sessionStore) create(now time.Time, ip, userAgent string) (string, error) {
	tokenBytes := make([]byte, sessionTokenBytes)
	if _, err := rand.Read(tokenBytes); err != nil {
		return "", err
	}
	token := base64.RawURLEncoding.EncodeToString(tokenBytes)
	hash := sha256.Sum256([]byte(token))
	key := hex.EncodeToString(hash[:])
	if len(userAgent) > maxUserAgentBytes {
		userAgent = userAgent[:maxUserAgentBytes]
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if s.sessions == nil {
		s.sessions = make(map[string]*sessionRecord)
	}
	if _, exists := s.sessions[key]; exists {
		return "", errors.New("生成重复的会话标识")
	}
	next := cloneSessionMap(s.sessions)
	for sessionKey, record := range next {
		if record.revoked {
			delete(next, sessionKey)
		}
	}
	next[key] = &sessionRecord{
		created:   now,
		lastUsed:  now,
		SessionID: key[:sessionIDLength],
		IP:        ip,
		UserAgent: userAgent,
		tokenHash: hash,
	}
	pruneSessionLimit(next)
	if err := s.writeSessionsLocked(next); err != nil {
		return "", err
	}
	s.sessions = next
	return token, nil
}

// validate 只保存并比较 token 的 SHA-256 哈希。lastUsed 每分钟最多持久化一次，
// 快速路径只做一次读锁查找，不克隆或扫描整个会话表。
func (s *sessionStore) validate(token string, timeoutDays int, now time.Time) (bool, string, error) {
	hash := sha256.Sum256([]byte(token))
	key := hex.EncodeToString(hash[:])

	s.mu.RLock()
	record, ok := s.sessions[key]
	valid := ok &&
		!record.revoked &&
		subtle.ConstantTimeCompare(record.tokenHash[:], hash[:]) == 1 &&
		!sessionExpired(record, timeoutDays, now)
	needsSlidingUpdate := valid && now.Sub(record.lastUsed) > sessionWriteDelay
	s.mu.RUnlock()

	if !ok {
		return false, "", nil
	}
	if !valid {
		return s.removeIfInvalid(key, hash, timeoutDays, now)
	}
	if !needsSlidingUpdate {
		return true, token, nil
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	current, exists := s.sessions[key]
	if !exists || current.revoked ||
		subtle.ConstantTimeCompare(current.tokenHash[:], hash[:]) != 1 ||
		sessionExpired(current, timeoutDays, now) {
		if exists {
			next := cloneSessionMap(s.sessions)
			delete(next, key)
			if err := s.writeSessionsLocked(next); err != nil {
				return false, "", err
			}
			s.sessions = next
		}
		return false, "", nil
	}
	// Another waiting request may already have persisted the sliding timestamp.
	// Re-check after acquiring the write lock to avoid serial duplicate disk writes.
	if now.Sub(current.lastUsed) <= sessionWriteDelay {
		return true, token, nil
	}
	next := cloneSessionMap(s.sessions)
	current = next[key]
	current.lastUsed = now
	if err := s.writeSessionsLocked(next); err != nil {
		return false, "", err
	}
	s.sessions = next
	return true, token, nil
}

func sessionExpired(record *sessionRecord, timeoutDays int, now time.Time) bool {
	if timeoutDays <= 0 {
		return false
	}
	cutoff := now.Add(-time.Duration(timeoutDays) * 24 * time.Hour)
	return record.lastUsed.Before(cutoff)
}

func (s *sessionStore) removeIfInvalid(key string, hash [32]byte, timeoutDays int, now time.Time) (bool, string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	record, exists := s.sessions[key]
	if !exists {
		return false, "", nil
	}
	if !record.revoked &&
		subtle.ConstantTimeCompare(record.tokenHash[:], hash[:]) == 1 &&
		!sessionExpired(record, timeoutDays, now) {
		// 初次读锁已观察到无效状态，当前请求按失败处理；
		// 下一次请求可以通过正常快速路径恢复。
		return false, "", nil
	}
	next := cloneSessionMap(s.sessions)
	delete(next, key)
	if err := s.writeSessionsLocked(next); err != nil {
		return false, "", err
	}
	s.sessions = next
	return false, "", nil
}

func (s *sessionStore) revoke(token string) error {
	hash := sha256.Sum256([]byte(token))
	key := hex.EncodeToString(hash[:])
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, exists := s.sessions[key]; !exists {
		return nil
	}
	next := cloneSessionMap(s.sessions)
	delete(next, key)
	if err := s.writeSessionsLocked(next); err != nil {
		return err
	}
	s.sessions = next
	return nil
}

func (s *sessionStore) revokeBySessionID(sessionID string) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for key, record := range s.sessions {
		if record.SessionID != sessionID {
			continue
		}
		next := cloneSessionMap(s.sessions)
		delete(next, key)
		if err := s.writeSessionsLocked(next); err != nil {
			return false, err
		}
		s.sessions = next
		return true, nil
	}
	return false, nil
}

func (s *sessionStore) revokeAll() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	next := make(map[string]*sessionRecord)
	if err := s.writeSessionsLocked(next); err != nil {
		return err
	}
	s.sessions = next
	return nil
}

func (s *sessionStore) list(timeoutDays int, currentToken string, now time.Time) ([]sessionInfo, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	next := cloneSessionMap(s.sessions)
	changed := false
	var cutoff time.Time
	if timeoutDays > 0 {
		cutoff = now.Add(-time.Duration(timeoutDays) * 24 * time.Hour)
	}
	for key, record := range next {
		if record.revoked || (!cutoff.IsZero() && record.lastUsed.Before(cutoff)) {
			delete(next, key)
			changed = true
		}
	}
	if changed {
		if err := s.writeSessionsLocked(next); err != nil {
			return nil, err
		}
		s.sessions = next
	}

	hash := sha256.Sum256([]byte(currentToken))
	currentID := hex.EncodeToString(hash[:])[:sessionIDLength]
	infos := make([]sessionInfo, 0, len(s.sessions))
	for key, record := range s.sessions {
		sessionID := record.SessionID
		if sessionID == "" {
			sessionID = key[:sessionIDLength]
		}
		infos = append(infos, sessionInfo{
			SessionID: sessionID,
			IP:        record.IP,
			UserAgent: record.UserAgent,
			LastUsed:  record.lastUsed.Format("2006-01-02 15:04:05"),
			IsCurrent: sessionID == currentID,
		})
	}
	sort.Slice(infos, func(i, j int) bool {
		if infos[i].LastUsed == infos[j].LastUsed {
			return infos[i].SessionID < infos[j].SessionID
		}
		return infos[i].LastUsed > infos[j].LastUsed
	})
	return infos, nil
}

func (s *sessionStore) cleanup(timeoutDays int, now time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	changed := false
	for _, record := range s.sessions {
		if record.revoked || sessionExpired(record, timeoutDays, now) {
			changed = true
			break
		}
	}
	if !changed {
		return nil
	}
	next := cloneSessionMap(s.sessions)
	for key, record := range next {
		if record.revoked || sessionExpired(record, timeoutDays, now) {
			delete(next, key)
		}
	}
	pruneSessionLimit(next)
	if err := s.writeSessionsLocked(next); err != nil {
		return err
	}
	s.sessions = next
	return nil
}

func (s *server) sessionCleanupLoop(stop <-chan struct{}) {
	ticker := time.NewTicker(10 * time.Minute)
	defer ticker.Stop()
	for {
		select {
		case now := <-ticker.C:
			timeoutDays := s.store.config().SessionTimeoutDays
			if err := s.sessions.cleanup(timeoutDays, now); err != nil {
				log.Printf("清理过期会话失败: %v", err)
			}
		case <-stop:
			return
		}
	}
}

func pruneSessionLimit(sessions map[string]*sessionRecord) {
	if len(sessions) <= maxSessions {
		return
	}
	keys := make([]string, 0, len(sessions))
	for key := range sessions {
		keys = append(keys, key)
	}
	sort.Slice(keys, func(i, j int) bool {
		return sessions[keys[i]].lastUsed.Before(sessions[keys[j]].lastUsed)
	})
	for _, key := range keys[:len(keys)-maxSessions] {
		delete(sessions, key)
	}
}

func (s *server) authenticate(w http.ResponseWriter, r *http.Request) (string, Config, bool) {
	cfg := s.store.config()
	if !cfg.PasswordEnabled {
		// 管理员关闭访问密码后站点公开，跳过会话校验；其余安全机制不变。
		return "", cfg, true
	}
	cookie, err := r.Cookie(cookieName)
	if err != nil || cookie.Value == "" || len(cookie.Value) > 128 {
		return "", cfg, false
	}
	valid, _, err := s.sessions.validate(cookie.Value, cfg.SessionTimeoutDays, time.Now())
	if !valid {
		if err != nil {
			log.Printf("校验会话失败: %v", err)
		}
		return "", cfg, false
	}
	s.setSessionCookie(w, cookie.Value, cfg, s.requestUsesHTTPS(r))
	return cookie.Value, cfg, true
}

func (s *server) setSessionCookie(w http.ResponseWriter, token string, cfg Config, secure bool) {
	if token == "" {
		return
	}
	days := cfg.SessionTimeoutDays
	if days < minSessionDays || days > maxSessionDays {
		days = defaultSessionDays
	}
	expires := time.Now().Add(time.Duration(days) * 24 * time.Hour)
	c := &http.Cookie{
		Name:     cookieName,
		Value:    token,
		Path:     "/",
		MaxAge:   days * 24 * 60 * 60,
		Expires:  expires,
		HttpOnly: true,
		Secure:   secure,
		SameSite: http.SameSiteLaxMode,
	}
	w.Header().Set("Set-Cookie", c.String())
}

func (s *server) clearSessionCookie(w http.ResponseWriter, secure bool) {
	c := &http.Cookie{
		Name:     cookieName,
		Value:    "",
		Path:     "/",
		MaxAge:   -1,
		Expires:  time.Unix(1, 0),
		HttpOnly: true,
		Secure:   secure,
		SameSite: http.SameSiteLaxMode,
	}
	w.Header().Set("Set-Cookie", c.String())
}

func (l *loginLimiter) cleanupLocked(now time.Time) {
	if l.ips == nil {
		l.ips = make(map[string]loginAttempt)
	}
	if l.expiry.indices == nil {
		l.expiry.indices = make(map[string]int)
	}
	// The expiry min-heap makes request-time cleanup proportional only to expired entries.
	for len(l.expiry.items) > 0 && !now.Before(l.expiry.items[0].expires) {
		item := heap.Pop(&l.expiry).(loginExpiryItem)
		delete(l.ips, item.ip)
	}
	if !l.globalWindowStart.IsZero() && !now.Before(l.globalWindowStart.Add(loginLockWindow)) {
		l.globalFailures = 0
		l.globalWindowStart = time.Time{}
	}
}

func (l *loginLimiter) blocked(ip string, now time.Time) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.cleanupLocked(now)
	attempt := l.ips[ip]
	return now.Before(attempt.lockedUntil)
}

func (l *loginLimiter) challengeRequired(ip string, now time.Time) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.cleanupLocked(now)
	return l.ips[ip].failures > challengeAfterFail ||
		l.globalFailures >= globalChallengeAt
}

func (l *loginLimiter) recordFailure(ip string, now time.Time) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.cleanupLocked(now)
	if l.globalWindowStart.IsZero() {
		l.globalWindowStart = now
	}
	attempt, exists := l.ips[ip]
	if !exists && len(l.ips) >= maxLoginLimiterIPs {
		// Keep memory bounded; the global challenge threshold still protects this case.
		if l.globalFailures < globalChallengeAt {
			l.globalFailures++
		}
		return true
	}
	if attempt.failures < ipFailureLimit {
		attempt.failures++
	}
	attempt.lastSeen = now
	if attempt.failures >= ipFailureLimit {
		attempt.lockedUntil = now.Add(loginLockWindow)
	}
	l.ips[ip] = attempt
	item := loginExpiryItem{ip: ip, expires: now.Add(loginLockWindow)}
	if index, ok := l.expiry.indices[ip]; ok {
		l.expiry.items[index].expires = item.expires
		heap.Fix(&l.expiry, index)
	} else {
		heap.Push(&l.expiry, item)
	}
	if l.globalFailures < globalChallengeAt {
		l.globalFailures++
	}
	return attempt.failures > challengeAfterFail ||
		l.globalFailures >= globalChallengeAt
}

func (l *loginLimiter) recordSuccess(ip string) {
	l.mu.Lock()
	if index, ok := l.expiry.indices[ip]; ok {
		heap.Remove(&l.expiry, index)
	}
	delete(l.ips, ip)
	// Clearing a successful address also removes its expiry heap entry.
	l.globalFailures = 0
	l.globalWindowStart = time.Time{}
	l.mu.Unlock()
}

func newLoginChallengeStore() *loginChallengeStore {
	return &loginChallengeStore{byIP: make(map[string]loginChallenge)}
}

func (c *loginChallengeStore) cleanupLocked(now time.Time) {
	for ip, challenge := range c.byIP {
		if !now.Before(challenge.expires) {
			delete(c.byIP, ip)
		}
	}
}

func (c *loginChallengeStore) issue(ip string, now time.Time) (loginChallengeResponse, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.byIP == nil {
		c.byIP = make(map[string]loginChallenge)
	}
	c.cleanupLocked(now)
	if existing, ok := c.byIP[ip]; ok && now.Before(existing.expires) {
		return loginChallengeResponse{Token: existing.token, Difficulty: existing.difficulty}, nil
	}
	if len(c.byIP) >= maxChallenges {
		// 挑战只能提高攻击成本，不能反过来成为登录入口的单点阻塞。
		// 满额时淘汰最早过期的一项，让新来源仍能获得挑战。
		var oldestIP string
		var oldestExpiry time.Time
		for candidateIP, candidate := range c.byIP {
			if oldestIP == "" || candidate.expires.Before(oldestExpiry) {
				oldestIP = candidateIP
				oldestExpiry = candidate.expires
			}
		}
		delete(c.byIP, oldestIP)
	}
	tokenBytes := make([]byte, 24)
	if _, err := rand.Read(tokenBytes); err != nil {
		return loginChallengeResponse{}, err
	}
	challenge := loginChallenge{
		token:      base64.RawURLEncoding.EncodeToString(tokenBytes),
		ip:         ip,
		difficulty: challengeDifficulty,
		expires:    now.Add(challengeTTL),
	}
	c.byIP[ip] = challenge
	return loginChallengeResponse{Token: challenge.token, Difficulty: challenge.difficulty}, nil
}

// verifyAndConsume 只接受有界十进制 nonce，并在 proof 有效后立即作废挑战。
func (c *loginChallengeStore) verifyAndConsume(ip, token, proof string, now time.Time) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	challenge, ok := c.byIP[ip]
	if !ok || challenge.token != token {
		return false
	}
	if !now.Before(challenge.expires) {
		delete(c.byIP, ip)
		return false
	}
	if !validLoginProof(challenge, proof) {
		return false
	}
	delete(c.byIP, ip)
	return true
}

func validLoginProof(challenge loginChallenge, proof string) bool {
	prefix := challenge.token + ":"
	if !strings.HasPrefix(proof, prefix) {
		return false
	}
	nonce := proof[len(prefix):]
	if len(nonce) == 0 || len(nonce) > 32 {
		return false
	}
	for _, r := range nonce {
		if r < '0' || r > '9' {
			return false
		}
	}
	digest := sha256.Sum256([]byte(proof))
	zeros := 0
	for _, value := range digest {
		if value == 0 {
			zeros += 8
			continue
		}
		zeros += bits.LeadingZeros8(value)
		break
	}
	return zeros >= challenge.difficulty
}

func (l *loginLimiter) cleanupLoop(stop <-chan struct{}) {
	ticker := time.NewTicker(time.Minute)
	defer ticker.Stop()
	for {
		select {
		case now := <-ticker.C:
			l.mu.Lock()
			l.cleanupLocked(now)
			l.mu.Unlock()
		case <-stop:
			return
		}
	}
}

func (s *server) route(w http.ResponseWriter, r *http.Request) {
	switch r.URL.Path {
	case "/":
		s.handlePage(w, r, "web/index.html", true)
	case "/settings":
		s.handlePage(w, r, "web/settings.html", true)
	case "/settings/site":
		s.handlePage(w, r, "web/settings-site.html", true)
	case "/settings/devices":
		s.handlePage(w, r, "web/settings-devices.html", true)
	case "/settings/login-logs":
		s.handlePage(w, r, "web/settings-login-logs.html", true)
	case "/login":
		s.handleLoginPage(w, r)
	case "/assets/app.css", "/assets/login.css", "/assets/settings.css", "/assets/edit.css", "/assets/toast.css", "/assets/index.js", "/assets/edit.js", "/assets/settings.js", "/assets/login.js", "/assets/toast.js", "/assets/api.js", "/assets/navigation-cache.js":
		s.handleAsset(w, r)
	case "/api/data":
		s.handleData(w, r)
	case "/api/site":
		s.handleSite(w, r)
	case "/api/save":
		s.handleSave(w, r)
	case "/api/config":
		s.handleConfig(w, r)
	case "/api/sessions":
		s.handleSessions(w, r)
	case "/api/login-logs":
		s.handleLoginLogs(w, r)
	case "/api/sessions/revoke":
		s.handleRevokeSession(w, r)
	case "/api/login":
		s.handleLogin(w, r)
	case "/api/logout":
		s.handleLogout(w, r)
	case "/api/logout-all":
		s.handleLogoutAll(w, r)
	default:
		writeError(w, http.StatusNotFound, "页面不存在")
	}
}

func (s *server) handlePage(w http.ResponseWriter, r *http.Request, name string, requiresAuth bool) {
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", http.MethodGet)
		writeError(w, http.StatusMethodNotAllowed, "请求方法不允许")
		return
	}
	if requiresAuth {
		if _, _, ok := s.authenticate(w, r); !ok {
			http.Redirect(w, r, "/login", http.StatusFound)
			return
		}
	}
	s.serveHTML(w, name)
}

func (s *server) handleLoginPage(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", http.MethodGet)
		writeError(w, http.StatusMethodNotAllowed, "请求方法不允许")
		return
	}
	if _, _, ok := s.authenticate(w, r); ok {
		http.Redirect(w, r, "/", http.StatusFound)
		return
	}
	s.serveHTML(w, "web/login.html")
}

type embeddedAsset struct {
	contentType string
	identity    []byte
	compressed  []byte
	etag        string
	gzipETag    string
}

var (
	staticAssetsOnce sync.Once
	staticAssets     map[string]embeddedAsset
	embeddedHTML     map[string][]byte
	staticAssetsErr  error
)

var embeddedAssetTypes = map[string]string{
	"/assets/app.css":             "text/css; charset=utf-8",
	"/assets/login.css":           "text/css; charset=utf-8",
	"/assets/settings.css":        "text/css; charset=utf-8",
	"/assets/edit.css":            "text/css; charset=utf-8",
	"/assets/toast.css":           "text/css; charset=utf-8",
	"/assets/index.js":            "text/javascript; charset=utf-8",
	"/assets/edit.js":             "text/javascript; charset=utf-8",
	"/assets/settings.js":         "text/javascript; charset=utf-8",
	"/assets/login.js":            "text/javascript; charset=utf-8",
	"/assets/toast.js":            "text/javascript; charset=utf-8",
	"/assets/api.js":              "text/javascript; charset=utf-8",
	"/assets/navigation-cache.js": "text/javascript; charset=utf-8",
}

func preloadStaticAssets() error {
	staticAssetsOnce.Do(func() {
		assets := make(map[string]embeddedAsset, len(embeddedAssetTypes))
		pages := make(map[string][]byte, 5)
		for _, name := range []string{"web/index.html", "web/settings.html", "web/settings-site.html", "web/settings-devices.html", "web/settings-login-logs.html", "web/login.html"} {
			data, err := webFS.ReadFile(name)
			if err != nil {
				staticAssetsErr = err
				return
			}
			pages[name] = append([]byte(nil), data...)
		}
		for route, contentType := range embeddedAssetTypes {
			data, err := webFS.ReadFile("web" + strings.TrimPrefix(route, "/assets"))
			if err != nil {
				staticAssetsErr = err
				return
			}
			var compressed bytes.Buffer
			writer, err := gzip.NewWriterLevel(&compressed, gzip.BestCompression)
			if err != nil {
				staticAssetsErr = err
				return
			}
			if _, err := writer.Write(data); err != nil {
				staticAssetsErr = err
				_ = writer.Close()
				return
			}
			if err := writer.Close(); err != nil {
				staticAssetsErr = err
				return
			}
			identityHash := sha256.Sum256(data)
			gzipHash := sha256.Sum256(compressed.Bytes())
			assets[route] = embeddedAsset{
				contentType: contentType,
				identity:    append([]byte(nil), data...),
				compressed:  append([]byte(nil), compressed.Bytes()...),
				etag:        fmt.Sprintf("\"%x\"", identityHash),
				gzipETag:    fmt.Sprintf("\"%x\"", gzipHash),
			}
		}
		staticAssets = assets
		embeddedHTML = pages
	})
	return staticAssetsErr
}

func (s *server) handleAsset(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", http.MethodGet)
		writeError(w, http.StatusMethodNotAllowed, "请求方法不允许")
		return
	}
	cachePolicy := staticAssetCache
	if r.URL.Query().Get("v") != "" {
		cachePolicy = versionedAssetCache
	}
	w.Header().Set("Cache-Control", cachePolicy)
	w.Header().Set("Vary", "Accept-Encoding")
	if err := preloadStaticAssets(); err != nil {
		log.Printf("读取内嵌静态资源失败: %v", err)
		writeError(w, http.StatusInternalServerError, "服务暂时不可用")
		return
	}
	asset, ok := staticAssets[r.URL.Path]
	if !ok {
		writeError(w, http.StatusNotFound, "页面不存在")
		return
	}
	useGzip := acceptsGzip(r.Header.Get("Accept-Encoding"))
	body, etag := asset.identity, asset.etag
	if useGzip {
		body, etag = asset.compressed, asset.gzipETag
	}
	w.Header().Set("Content-Type", asset.contentType)
	w.Header().Set("ETag", etag)
	if entityTagMatches(strings.Join(r.Header.Values("If-None-Match"), ","), etag, true) {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	if useGzip {
		w.Header().Set("Content-Encoding", "gzip")
	}
	w.Header().Set("Content-Length", strconv.Itoa(len(body)))
	_, _ = w.Write(body)
}

// serveHTML 在输出前把 __SITE_TITLE__ 占位符替换为当前站点标题（已做 HTML 转义）。
func (s *server) serveHTML(w http.ResponseWriter, name string) {
	if err := preloadStaticAssets(); err != nil {
		log.Printf("预加载内嵌页面失败: %v", err)
		writeError(w, http.StatusInternalServerError, "服务暂时不可用")
		return
	}
	data, ok := embeddedHTML[name]
	if !ok {
		log.Printf("找不到内嵌页面: %s", name)
		writeError(w, http.StatusInternalServerError, "服务暂时不可用")
		return
	}
	title := html.EscapeString(s.store.config().SiteTitle)
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write(bytes.ReplaceAll(data, []byte("__SITE_TITLE__"), []byte(title)))
}

func (s *server) handleData(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", http.MethodGet)
		writeError(w, http.StatusMethodNotAllowed, "请求方法不允许")
		return
	}
	if _, _, ok := s.authenticate(w, r); !ok {
		writeError(w, http.StatusUnauthorized, "需要登录")
		return
	}
	snapshot := s.store.navigationSnapshot()
	w.Header().Add("Vary", "Accept-Encoding")
	useGzip := len(snapshot.gzipBody) > 0 && acceptsGzip(r.Header.Get("Accept-Encoding"))
	etag := snapshot.etag
	if useGzip {
		// Encoded bytes differ; the weak validator identifies equivalent JSON.
		// Writes always use the canonical strong X-Navigation-Version.
		etag = "W/" + etag
	}
	w.Header().Set("ETag", etag)
	w.Header().Set("X-Navigation-Version", snapshot.etag)
	w.Header().Set("Cache-Control", "private, no-store")
	if entityTagMatches(strings.Join(r.Header.Values("If-None-Match"), ","), snapshot.etag, true) {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	if useGzip {
		w.Header().Set("Content-Encoding", "gzip")
		w.Header().Set("Content-Length", strconv.Itoa(len(snapshot.gzipBody)))
		_, _ = w.Write(snapshot.gzipBody)
		return
	}
	_, _ = w.Write(snapshot.body)
}

// entityTagMatches parses complete entity-tag lists, including commas inside opaque tags.
// Wildcards are accepted for reads only: writes must name a concrete base version.
func entityTagMatches(value, current string, weak bool) bool {
	value = strings.TrimSpace(value)
	if value == "*" {
		return weak
	}
	matched := false
	for value != "" {
		if value[0] == ',' {
			value = strings.TrimSpace(value[1:])
			continue
		}
		isWeak := strings.HasPrefix(value, "W/")
		if isWeak {
			value = value[2:]
		}
		if len(value) == 0 || value[0] != '"' {
			return false
		}
		end := 1
		for end < len(value) && value[end] != '"' {
			if value[end] < 0x21 || value[end] == 0x7f {
				return false
			}
			end++
		}
		if end == len(value) {
			return false
		}
		matched = matched || ((!isWeak || weak) && value[:end+1] == current)
		value = strings.TrimSpace(value[end+1:])
		if value != "" && value[0] != ',' {
			return false
		}
	}
	return matched
}

func (s *server) handleSite(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", http.MethodGet)
		writeError(w, http.StatusMethodNotAllowed, "请求方法不允许")
		return
	}
	cfg := s.store.config()
	writeJSON(w, http.StatusOK, struct {
		SiteTitle       string `json:"siteTitle"`
		PasswordEnabled bool   `json:"passwordEnabled"`
	}{SiteTitle: cfg.SiteTitle, PasswordEnabled: cfg.PasswordEnabled})
}

func (s *server) handleConfig(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		if _, _, ok := s.authenticate(w, r); !ok {
			writeError(w, http.StatusUnauthorized, "需要登录")
			return
		}
		writeJSON(w, http.StatusOK, s.store.config())
	case http.MethodPost:
		if !s.requireWrite(w, r, true) {
			return
		}
		token, _, ok := s.authenticate(w, r)
		if !ok {
			writeError(w, http.StatusUnauthorized, "需要登录")
			return
		}
		var raw struct {
			SessionTimeoutDays *int    `json:"session_timeout_days"`
			SiteTitle          *string `json:"site_title"`
			PasswordEnabled    *bool   `json:"password_enabled"`
			LoginLogLimit      *int    `json:"login_log_limit"`
		}
		if err := decodeJSONBody(w, r, &raw); err != nil {
			writeError(w, http.StatusBadRequest, "请求体格式无效")
			return
		}
		// 未提交的字段沿用当前配置，便于分表单保存。
		cfg := s.store.config()
		if raw.SessionTimeoutDays != nil {
			cfg.SessionTimeoutDays = *raw.SessionTimeoutDays
		}
		if raw.SiteTitle != nil {
			cfg.SiteTitle = strings.TrimSpace(*raw.SiteTitle)
		}
		if raw.PasswordEnabled != nil {
			cfg.PasswordEnabled = *raw.PasswordEnabled
		}
		if raw.LoginLogLimit != nil {
			if *raw.LoginLogLimit < minLoginLogLimit || *raw.LoginLogLimit > maxLoginLogLimit {
				writeError(w, http.StatusBadRequest, "login_log_limit 必须是 1–1000 的整数")
				return
			}
			cfg.LoginLogLimit = *raw.LoginLogLimit
		}
		if err := validateConfig(cfg); err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		if err := s.store.saveConfig(cfg); err != nil {
			log.Printf("保存配置失败: %v", err)
			writeError(w, http.StatusInternalServerError, "保存失败")
			return
		}
		s.setSessionCookie(w, token, cfg, s.requestUsesHTTPS(r))
		writeJSON(w, http.StatusOK, cfg)
	default:
		w.Header().Set("Allow", "GET, POST")
		writeError(w, http.StatusMethodNotAllowed, "请求方法不允许")
	}
}

func (s *server) handleSessions(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", http.MethodGet)
		writeError(w, http.StatusMethodNotAllowed, "请求方法不允许")
		return
	}
	token, cfg, ok := s.authenticate(w, r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "需要登录")
		return
	}
	sessions, err := s.sessions.list(cfg.SessionTimeoutDays, token, time.Now())
	if err != nil {
		log.Printf("读取会话列表失败: %v", err)
		writeError(w, http.StatusInternalServerError, "读取设备列表失败")
		return
	}
	writeJSON(w, http.StatusOK, sessions)
}

func validSessionID(value string) bool {
	if len(value) != sessionIDLength {
		return false
	}
	_, err := hex.DecodeString(value)
	return err == nil
}

func (s *server) handleRevokeSession(w http.ResponseWriter, r *http.Request) {
	if !s.requireWrite(w, r, true) {
		return
	}
	token, _, ok := s.authenticate(w, r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "需要登录")
		return
	}
	var payload struct {
		SessionID string `json:"session_id"`
	}
	if err := decodeJSONBody(w, r, &payload); err != nil || !validSessionID(payload.SessionID) {
		writeError(w, http.StatusBadRequest, "session_id 格式无效")
		return
	}
	revoked, err := s.sessions.revokeBySessionID(payload.SessionID)
	if err != nil {
		log.Printf("撤销会话失败: %v", err)
		writeError(w, http.StatusInternalServerError, "撤销设备失败")
		return
	}
	if !revoked {
		writeError(w, http.StatusNotFound, "会话不存在")
		return
	}
	hash := sha256.Sum256([]byte(token))
	currentID := hex.EncodeToString(hash[:])[:sessionIDLength]
	if payload.SessionID == currentID {
		s.clearSessionCookie(w, s.requestUsesHTTPS(r))
	}
	writeJSON(w, http.StatusOK, apiOK{OK: true})
}

func (s *server) handleSave(w http.ResponseWriter, r *http.Request) {
	if !s.requireWrite(w, r, true) {
		return
	}
	if _, _, ok := s.authenticate(w, r); !ok {
		writeError(w, http.StatusUnauthorized, "需要登录")
		return
	}
	ifMatch := strings.TrimSpace(strings.Join(r.Header.Values("If-Match"), ","))
	if ifMatch == "" {
		writeError(w, http.StatusPreconditionRequired, "保存必须提供 If-Match 数据版本")
		return
	}
	var nav Navigation
	if err := decodeJSONBody(w, r, &nav); err != nil {
		writeError(w, http.StatusBadRequest, "导航数据格式无效")
		return
	}
	if err := validateNavigation(nav); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	snapshot, err := s.store.saveNavigationVersion(nav, ifMatch)
	if errors.Is(err, errNavigationConflict) {
		writeError(w, http.StatusPreconditionFailed, "导航数据已更新，请刷新后再保存")
		return
	}
	if err != nil {
		log.Printf("保存导航数据失败: %v", err)
		writeError(w, http.StatusInternalServerError, "保存失败")
		return
	}
	w.Header().Set("ETag", snapshot.etag)
	w.Header().Set("X-Navigation-Version", snapshot.etag)
	writeJSON(w, http.StatusOK, struct {
		OK   bool            `json:"ok"`
		Data json.RawMessage `json:"data"`
	}{OK: true, Data: json.RawMessage(snapshot.body)})
}

func (s *server) handleLogin(w http.ResponseWriter, r *http.Request) {
	if !s.requireWrite(w, r, true) {
		return
	}
	secureCookie := s.requestUsesHTTPS(r)
	cfg := s.store.config()
	if !cfg.PasswordEnabled {
		writeError(w, http.StatusBadRequest, "访问密码未启用")
		return
	}
	ip := s.clientIP(r)
	now := time.Now()
	if s.limiter.blocked(ip, now) {
		s.recordLoginLog(r, false, "rate_limited")
		s.loginBusy(w)
		return
	}
	var payload struct {
		Password  string `json:"password"`
		Challenge string `json:"challenge"`
		Proof     string `json:"proof"`
	}
	if err := decodeJSONBodyWithLimit(w, r, &payload, maxLoginBody); err != nil {
		s.recordLoginLog(r, false, "invalid_request")
		s.loginFailed(w)
		return
	}

	if secureCookie && s.limiter.challengeRequired(ip, time.Now()) {
		if payload.Challenge == "" || payload.Proof == "" {
			s.recordLoginLog(r, false, "challenge_required")
			s.loginFailedWithChallenge(w, ip, time.Now())
			return
		}
		if !s.challengeStore().verifyAndConsume(ip, payload.Challenge, payload.Proof, time.Now()) {
			s.recordLoginLog(r, false, "invalid_challenge")
			s.loginFailedWithChallenge(w, ip, time.Now())
			return
		}
	}

	if !s.acquireLoginSlot() {
		s.recordLoginLog(r, false, "system_busy")
		s.loginBusy(w)
		return
	}
	s.hashMu.Lock()
	// 密码校验串行化；最多一个执行、两个等待，排队满时直接拒绝。
	if s.limiter.blocked(ip, time.Now()) {
		s.hashMu.Unlock()
		s.releaseLoginSlot()
		s.recordLoginLog(r, false, "rate_limited")
		s.loginBusy(w)
		return
	}
	valid := verifyPassword(s.password, payload.Password)
	s.hashMu.Unlock()
	s.releaseLoginSlot()
	if !valid {
		s.recordLoginLog(r, false, "invalid_credentials")
		if s.limiter.recordFailure(ip, time.Now()) && secureCookie {
			s.loginFailedWithChallenge(w, ip, time.Now())
			return
		}
		s.loginFailed(w)
		return
	}
	userAgent := strings.TrimSpace(r.UserAgent())
	if userAgent == "" {
		userAgent = "未知设备"
	}
	token, err := s.sessions.create(time.Now(), ip, userAgent)
	if err != nil {
		log.Printf("创建会话失败: %v", err)
		s.recordLoginLog(r, false, "session_error")
		s.loginFailed(w)
		return
	}
	s.limiter.recordSuccess(ip)
	s.recordLoginLog(r, true, "")
	s.setSessionCookie(w, token, cfg, secureCookie)
	writeJSON(w, http.StatusOK, apiOK{OK: true})
}

func (s *server) loginFailed(w http.ResponseWriter) {
	writeError(w, http.StatusUnauthorized, "登录失败")
}

func (s *server) loginFailedWithChallenge(w http.ResponseWriter, ip string, now time.Time) {
	challenge, err := s.challengeStore().issue(ip, now)
	if err != nil {
		log.Printf("签发登录挑战失败: %v", err)
		s.loginFailed(w)
		return
	}
	writeJSON(w, http.StatusUnauthorized, struct {
		Error     string                 `json:"error"`
		Challenge loginChallengeResponse `json:"challenge"`
	}{
		Error:     "登录失败",
		Challenge: challenge,
	})
}

func (s *server) loginBusy(w http.ResponseWriter) {
	w.Header().Set("Retry-After", "1")
	writeError(w, http.StatusTooManyRequests, "系统繁忙，请稍后再试")
}

func (s *server) challengeStore() *loginChallengeStore {
	s.challengeOnce.Do(func() {
		if s.challenges == nil {
			s.challenges = newLoginChallengeStore()
		}
	})
	return s.challenges
}

func (s *server) acquireLoginSlot() bool {
	s.loginQueueOnce.Do(func() {
		s.loginSlots = make(chan struct{}, loginQueueSize)
	})
	select {
	case s.loginSlots <- struct{}{}:
		return true
	default:
		return false
	}
}

func (s *server) releaseLoginSlot() {
	<-s.loginSlots
}

func (s *server) handleLogout(w http.ResponseWriter, r *http.Request) {
	if !s.requireWrite(w, r, false) {
		return
	}
	if cookie, err := r.Cookie(cookieName); err == nil {
		if err := s.sessions.revoke(cookie.Value); err != nil {
			log.Printf("退出当前设备失败: %v", err)
			writeError(w, http.StatusInternalServerError, "退出失败")
			return
		}
	}
	s.clearSessionCookie(w, s.requestUsesHTTPS(r))
	writeJSON(w, http.StatusOK, apiOK{OK: true})
}

func (s *server) handleLogoutAll(w http.ResponseWriter, r *http.Request) {
	if !s.requireWrite(w, r, false) {
		return
	}
	if _, _, ok := s.authenticate(w, r); !ok {
		writeError(w, http.StatusUnauthorized, "需要登录")
		return
	}
	if err := s.sessions.revokeAll(); err != nil {
		log.Printf("退出所有设备失败: %v", err)
		writeError(w, http.StatusInternalServerError, "退出失败")
		return
	}
	s.clearSessionCookie(w, s.requestUsesHTTPS(r))
	writeJSON(w, http.StatusOK, apiOK{OK: true})
}

func (s *server) requireWrite(w http.ResponseWriter, r *http.Request, requireJSON bool) bool {
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		writeError(w, http.StatusMethodNotAllowed, "请求方法不允许")
		return false
	}
	// Origin 缺失时也必须拒绝，防止非浏览器客户端或 CSRF 绕过。
	if !originMatchesAny(r.Header.Get("Origin"), s.siteOrigins) {
		writeError(w, http.StatusForbidden, "请求来源不允许")
		return false
	}
	if requireJSON {
		mediaType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
		if err != nil || mediaType != "application/json" {
			writeError(w, http.StatusUnsupportedMediaType, "Content-Type 必须为 application/json")
			return false
		}
	}
	return true
}

func decodeJSONBody(w http.ResponseWriter, r *http.Request, dst any) error {
	return decodeJSONBodyWithLimit(w, r, dst, maxJSONBody)
}

func decodeJSONBodyWithLimit(w http.ResponseWriter, r *http.Request, dst any, limit int64) error {
	r.Body = http.MaxBytesReader(w, r.Body, limit)
	defer r.Body.Close()
	decoder := json.NewDecoder(r.Body)
	if err := decoder.Decode(dst); err != nil {
		return err
	}
	if err := decoder.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		return errors.New("请求体只能包含一个 JSON 值")
	}
	return nil
}

func validateNavigation(nav Navigation) error {
	if len(nav.Categories) > maxCategories {
		return fmt.Errorf("分类数量不能超过 %d", maxCategories)
	}
	for _, category := range nav.Categories {
		if utf8.RuneCountInString(category.Name) > maxTextRunes {
			return fmt.Errorf("分类名长度不能超过 %d", maxTextRunes)
		}
		if strings.TrimSpace(category.Name) == "" {
			return errors.New("分类名不能为空")
		}
		if len(category.Bookmarks) > maxBookmarks {
			return fmt.Errorf("每个分类的书签数量不能超过 %d", maxBookmarks)
		}
		for _, bookmark := range category.Bookmarks {
			if utf8.RuneCountInString(bookmark.Name) > maxTextRunes {
				return fmt.Errorf("书签名长度不能超过 %d", maxTextRunes)
			}
			if strings.TrimSpace(bookmark.Name) == "" {
				return errors.New("书签名不能为空")
			}
			if utf8.RuneCountInString(bookmark.Description) > maxDescriptionRunes {
				return fmt.Errorf("书签介绍长度不能超过 %d", maxDescriptionRunes)
			}
			if len(bookmark.URL) > maxURLBytes || !strings.HasPrefix(bookmark.URL, "http://") && !strings.HasPrefix(bookmark.URL, "https://") {
				return errors.New("URL 长度不能超过 2048，且必须以 http:// 或 https:// 开头")
			}
			u, err := url.Parse(bookmark.URL)
			if err != nil || u.Host == "" {
				return errors.New("URL 格式无效")
			}
			if utf8.RuneCountInString(bookmark.Icon) > maxTextRunes || !validIcon(bookmark.Icon) {
				return errors.New("icon 只能包含字母、数字、连字符和下划线，且长度不能超过 100")
			}
		}
	}
	return nil
}

func normalizeNavigation(nav *Navigation) {
	if nav.Categories == nil {
		nav.Categories = []Category{}
	}
	for i := range nav.Categories {
		if nav.Categories[i].Bookmarks == nil {
			nav.Categories[i].Bookmarks = []Bookmark{}
		}
	}
}

func validIcon(icon string) bool {
	for _, r := range icon {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			continue
		}
		return false
	}
	return true
}

func validateConfig(cfg Config) error {
	if cfg.SessionTimeoutDays < minSessionDays || cfg.SessionTimeoutDays > maxSessionDays {
		return errors.New("session_timeout_days 必须是 1–400 的整数")
	}
	if cfg.LoginLogLimit != 0 && (cfg.LoginLogLimit < minLoginLogLimit || cfg.LoginLogLimit > maxLoginLogLimit) {
		return errors.New("login_log_limit 必须是 1–1000 的整数")
	}
	title := strings.TrimSpace(cfg.SiteTitle)
	if title == "" || utf8.RuneCountInString(title) > maxTitleRunes {
		return errors.New("site_title 不能为空且长度不能超过 30")
	}
	return nil
}

func parsePasswordHash(encoded string) (*passwordHash, error) {
	encoded = strings.TrimSpace(encoded)
	if len(encoded) >= 2 {
		first, last := encoded[0], encoded[len(encoded)-1]
		if (first == '\'' && last == '\'') || (first == '"' && last == '"') {
			encoded = strings.TrimSpace(encoded[1 : len(encoded)-1])
		}
	}
	parts := strings.Split(encoded, "$")
	if len(parts) != 6 || parts[0] != "" || parts[1] != "argon2id" || parts[2] != "v=19" {
		return nil, errors.New("必须为 argon2id v=19 的 PHC 字符串")
	}
	params := make(map[string]int)
	for _, item := range strings.Split(parts[3], ",") {
		key, value, ok := strings.Cut(item, "=")
		if !ok {
			return nil, errors.New("参数格式无效")
		}
		n, err := strconv.Atoi(value)
		if err != nil {
			return nil, errors.New("参数格式无效")
		}
		params[key] = n
	}
	if params["m"] != 65536 || params["t"] != 1 || params["p"] != 4 {
		return nil, errors.New("必须使用 m=65536,t=1,p=4")
	}
	salt, err := decodeBase64(parts[4])
	if err != nil || len(salt) != 16 {
		return nil, errors.New("salt 必须为 16 字节 base64")
	}
	hash, err := decodeBase64(parts[5])
	if err != nil || len(hash) != 32 {
		return nil, errors.New("哈希必须为 32 字节 base64")
	}
	return &passwordHash{salt: salt, hash: hash}, nil
}

func decodeBase64(value string) ([]byte, error) {
	return base64.RawStdEncoding.Strict().DecodeString(value)
}

func verifyPassword(ph *passwordHash, password string) bool {
	candidate := argon2.IDKey([]byte(password), ph.salt, 1, 65536, 4, 32)
	return subtle.ConstantTimeCompare(candidate, ph.hash) == 1
}

func generatePasswordHash() error {
	fmt.Fprint(os.Stderr, "请输入密码（终端可能显示输入内容）: ")
	reader := bufio.NewReader(os.Stdin)
	password, err := reader.ReadString('\n')
	if err != nil && !errors.Is(err, io.EOF) {
		return err
	}
	password = strings.TrimSuffix(strings.TrimSuffix(password, "\n"), "\r")
	if password == "" {
		return errors.New("密码不能为空")
	}
	salt := make([]byte, 16)
	if _, err := rand.Read(salt); err != nil {
		return err
	}
	digest := argon2.IDKey([]byte(password), salt, 1, 65536, 4, 32)
	fmt.Printf("$argon2id$v=19$m=65536,t=1,p=4$%s$%s\n",
		base64.RawStdEncoding.EncodeToString(salt),
		base64.RawStdEncoding.EncodeToString(digest))
	return nil
}

func normalizeSiteOrigin(raw string) (string, error) {
	if strings.TrimSpace(raw) == "" {
		return "", errors.New("必须设置完整站点地址，例如 https://nav.example.com")
	}
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Scheme == "" || u.Host == "" || u.User != nil {
		return "", errors.New("必须是完整 URL")
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return "", errors.New("仅支持 http 或 https")
	}
	if (u.Path != "" && u.Path != "/") || u.RawQuery != "" || u.Fragment != "" {
		return "", errors.New("不能包含路径、查询参数或片段")
	}
	return strings.ToLower(u.Scheme) + "://" + strings.ToLower(u.Host), nil
}

func normalizeSiteOrigins(raw string) ([]string, error) {
	if strings.TrimSpace(raw) == "" {
		return nil, errors.New("必须设置至少一个完整站点地址，例如 https://nav.example.com")
	}
	parts := strings.Split(raw, ",")
	if len(parts) > maxSiteOrigins {
		return nil, fmt.Errorf("站点地址不能超过 %d 个", maxSiteOrigins)
	}
	origins := make([]string, 0, len(parts))
	seen := make(map[string]struct{}, len(parts))
	for i, part := range parts {
		if strings.TrimSpace(part) == "" {
			return nil, fmt.Errorf("第 %d 个站点地址为空", i+1)
		}
		origin, err := normalizeSiteOrigin(part)
		if err != nil {
			return nil, fmt.Errorf("第 %d 个站点地址无效: %w", i+1, err)
		}
		if _, ok := seen[origin]; ok {
			continue
		}
		seen[origin] = struct{}{}
		origins = append(origins, origin)
	}
	return origins, nil
}

func configuredSiteOrigins() ([]string, error) {
	raw := os.Getenv("SITE_ORIGINS")
	if strings.TrimSpace(raw) == "" {
		raw = os.Getenv("SITE_ORIGIN")
	}
	return normalizeSiteOrigins(raw)
}

func originMatches(origin, expected string) bool {
	if origin == "" {
		return false
	}
	u, err := url.Parse(origin)
	if err != nil || u.Scheme == "" || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return false
	}
	if u.Path != "" || strings.ContainsAny(origin, "?#") {
		return false
	}
	return strings.ToLower(u.Scheme)+"://"+strings.ToLower(u.Host) == expected
}

func originMatchesAny(origin string, expected []string) bool {
	for _, candidate := range expected {
		if originMatches(origin, candidate) {
			return true
		}
	}
	return false
}

func originUsesHTTPS(origin string) bool {
	u, err := url.Parse(strings.TrimSpace(origin))
	return err == nil && strings.EqualFold(u.Scheme, "https")
}

func (s *server) requestUsesHTTPS(r *http.Request) bool {
	// An allowed HTTP frontend must never downgrade a TLS API cookie.
	if r.TLS != nil {
		return true
	}
	if origin := strings.TrimSpace(r.Header.Get("Origin")); origin != "" && originMatchesAny(origin, s.siteOrigins) {
		if originUsesHTTPS(origin) {
			return true
		}
	}

	remote := remoteIP(r)
	remoteParsed := net.ParseIP(remote)
	if !s.trustProxy || remoteParsed == nil || !ipInNetworks(remoteParsed, s.trustedProxyNets) {
		return false
	}
	value := strings.TrimSpace(strings.Split(r.Header.Get("X-Forwarded-Proto"), ",")[0])
	return strings.EqualFold(value, "https")
}

func remoteIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(strings.TrimSpace(r.RemoteAddr))
	if err == nil && net.ParseIP(host) != nil {
		return host
	}
	if ip := net.ParseIP(strings.TrimSpace(r.RemoteAddr)); ip != nil {
		return ip.String()
	}
	return "unknown"
}

func parseTrustedProxyCIDRs(raw string) ([]*net.IPNet, error) {
	if strings.TrimSpace(raw) == "" {
		raw = "127.0.0.0/8,::1/128"
	}
	var networks []*net.IPNet
	for _, item := range strings.Split(raw, ",") {
		value := strings.TrimSpace(item)
		if value == "" {
			continue
		}
		if strings.Contains(value, "/") {
			_, network, err := net.ParseCIDR(value)
			if err != nil {
				return nil, fmt.Errorf("无效 CIDR %q", value)
			}
			networks = append(networks, network)
			continue
		}
		ip := net.ParseIP(value)
		if ip == nil {
			return nil, fmt.Errorf("无效 IP %q", value)
		}
		if ipv4 := ip.To4(); ipv4 != nil {
			networks = append(networks, &net.IPNet{IP: ipv4, Mask: net.CIDRMask(32, 32)})
		} else {
			networks = append(networks, &net.IPNet{IP: ip, Mask: net.CIDRMask(128, 128)})
		}
	}
	if len(networks) == 0 {
		return nil, errors.New("至少需要一个可信代理地址")
	}
	return networks, nil
}

func ipInNetworks(ip net.IP, networks []*net.IPNet) bool {
	for _, network := range networks {
		if network.Contains(ip) {
			return true
		}
	}
	return false
}

// TRUST_PROXY 默认 false。开启时只有 RemoteAddr 命中可信代理 CIDR，
// 才读取 X-Real-IP 或从右向左跳过可信代理后的 X-Forwarded-For 地址。
func (s *server) clientIP(r *http.Request) string {
	remote := remoteIP(r)
	remoteParsed := net.ParseIP(remote)
	if !s.trustProxy || remoteParsed == nil || !ipInNetworks(remoteParsed, s.trustedProxyNets) {
		return remote
	}
	if value := strings.TrimSpace(r.Header.Get("X-Real-IP")); value != "" {
		if ip := net.ParseIP(value); ip != nil {
			return ip.String()
		}
	}
	if value := r.Header.Get("X-Forwarded-For"); value != "" {
		values := strings.Split(value, ",")
		var firstValid string
		for index := len(values) - 1; index >= 0; index-- {
			ip := net.ParseIP(strings.TrimSpace(values[index]))
			if ip == nil {
				continue
			}
			if firstValid == "" {
				firstValid = ip.String()
			}
			if !ipInNetworks(ip, s.trustedProxyNets) {
				return ip.String()
			}
		}
		if firstValid != "" {
			return firstValid
		}
	}
	return remote
}

type gzipResponseWriter struct {
	http.ResponseWriter
	gzipWriter  *gzip.Writer
	wroteHeader bool
}

func (w *gzipResponseWriter) WriteHeader(statusCode int) {
	if w.wroteHeader {
		return
	}
	w.Header().Del("Content-Length")
	w.ResponseWriter.WriteHeader(statusCode)
	w.wroteHeader = true
}

func (w *gzipResponseWriter) Write(data []byte) (int, error) {
	if !w.wroteHeader {
		w.WriteHeader(http.StatusOK)
	}
	return w.gzipWriter.Write(data)
}

func acceptsGzip(header string) bool {
	explicit := -1.0
	explicitSet := false
	wildcard := -1.0
	wildcardSet := false
	for _, item := range strings.Split(header, ",") {
		parts := strings.Split(strings.TrimSpace(item), ";")
		encoding := strings.ToLower(strings.TrimSpace(parts[0]))
		quality := 1.0
		for _, parameter := range parts[1:] {
			key, value, ok := strings.Cut(strings.TrimSpace(parameter), "=")
			if !ok || !strings.EqualFold(strings.TrimSpace(key), "q") {
				continue
			}
			parsed, err := strconv.ParseFloat(strings.TrimSpace(value), 64)
			if err != nil || parsed < 0 || parsed > 1 {
				quality = 0
			} else {
				quality = parsed
			}
		}
		switch encoding {
		case "gzip", "x-gzip":
			if !explicitSet || quality > explicit {
				explicit = quality
				explicitSet = true
			}
		case "*":
			if !wildcardSet || quality > wildcard {
				wildcard = quality
				wildcardSet = true
			}
		}
	}
	if explicitSet {
		return explicit > 0
	}
	return wildcardSet && wildcard > 0
}

func (s *server) gzipMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/data" {
			w.Header().Add("Vary", "Accept-Encoding")
		}
		// Static assets use their own precompressed immutable-in-memory variants.
		if strings.HasPrefix(r.URL.Path, "/assets/") {
			next.ServeHTTP(w, r)
			return
		}
		// Navigation serves its precompressed snapshot with its own validators.
		// Never create a gzip stream for bodyless preflight responses.
		if r.URL.Path == "/api/data" || r.URL.Path == "/api/save" || r.Method == http.MethodOptions || !acceptsGzip(r.Header.Get("Accept-Encoding")) {
			next.ServeHTTP(w, r)
			return
		}

		w.Header().Set("Content-Encoding", "gzip")
		gzipWriter := gzip.NewWriter(w)
		gzipResponse := &gzipResponseWriter{
			ResponseWriter: w,
			gzipWriter:     gzipWriter,
		}
		defer func() {
			_ = gzipWriter.Close()
			gzipResponse.ResponseWriter = w
		}()
		next.ServeHTTP(gzipResponse, r)
	})
}

func (s *server) withSecurityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("X-Frame-Options", "DENY")
		connectSources := []string{"'self'"}
		for _, origin := range s.siteOrigins {
			connectSources = append(connectSources, origin)
		}
		w.Header().Set("Content-Security-Policy", "default-src 'self'; connect-src "+strings.Join(connectSources, " ")+"; style-src 'self' 'unsafe-inline'")
		w.Header().Set("Strict-Transport-Security", "max-age=31536000")
		next.ServeHTTP(w, r)
	})
}

func (s *server) withCORS(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.URL.Path, "/api/") {
			next.ServeHTTP(w, r)
			return
		}
		w.Header().Add("Vary", "Origin")
		origin := r.Header.Get("Origin")
		if origin != "" && !originMatchesAny(origin, s.siteOrigins) {
			writeError(w, http.StatusForbidden, "请求来源不允许")
			return
		}
		if origin != "" {
			w.Header().Set("Access-Control-Allow-Origin", strings.TrimSpace(origin))
			w.Header().Set("Access-Control-Allow-Credentials", "true")
			w.Header().Set("Access-Control-Expose-Headers", "ETag, X-Navigation-Version")
		}
		if r.Method != http.MethodOptions {
			next.ServeHTTP(w, r)
			return
		}
		w.Header().Add("Vary", "Access-Control-Request-Method")
		w.Header().Add("Vary", "Access-Control-Request-Headers")
		if origin == "" {
			writeError(w, http.StatusForbidden, "请求来源不允许")
			return
		}
		method := strings.ToUpper(strings.TrimSpace(r.Header.Get("Access-Control-Request-Method")))
		if method != http.MethodGet && method != http.MethodPost {
			writeError(w, http.StatusForbidden, "预检请求方法不允许")
			return
		}
		allowedHeaders := map[string]bool{"content-type": true, "if-none-match": true, "if-match": true}
		requested := make([]string, 0)
		for _, value := range strings.Split(r.Header.Get("Access-Control-Request-Headers"), ",") {
			name := strings.ToLower(strings.TrimSpace(value))
			if name == "" {
				continue
			}
			if !allowedHeaders[name] {
				writeError(w, http.StatusForbidden, "预检请求头不允许")
				return
			}
			requested = append(requested, name)
		}
		w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
		w.Header().Set("Access-Control-Allow-Headers", strings.Join(requested, ", "))
		w.Header().Set("Access-Control-Max-Age", "600")
		w.WriteHeader(http.StatusNoContent)
	})
}

type statusRecorder struct {
	http.ResponseWriter
	status int
}

func (w *statusRecorder) WriteHeader(code int) {
	if w.status == 0 {
		w.status = code
	}
	w.ResponseWriter.WriteHeader(code)
}

func (w *statusRecorder) Write(data []byte) (int, error) {
	if w.status == 0 {
		w.status = http.StatusOK
	}
	return w.ResponseWriter.Write(data)
}

func (s *server) withLogging(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		rec := &statusRecorder{ResponseWriter: w}
		next.ServeHTTP(rec, r)
		status := rec.status
		if status == 0 {
			status = http.StatusOK
		}
		// 只记录方法、路径、来源 IP、状态和耗时，绝不记录 Cookie 或请求体。
		log.Printf("%s %s %q -> %d (%s)", s.clientIP(r), r.Method, r.URL.Path, status, time.Since(start).Round(time.Millisecond))
	})
}

type apiOK struct {
	OK bool `json:"ok"`
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func writeError(w http.ResponseWriter, status int, message string) {
	// 对外错误只使用固定提示或输入校验提示，不包含路径、堆栈和内部变量。
	writeJSON(w, status, struct {
		Error string `json:"error"`
	}{Error: message})
}
