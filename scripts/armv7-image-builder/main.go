package main

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"path"
	"strings"
	"time"
)

type tarEntry struct {
	header *tar.Header
	data   []byte
}

func main() {
	if len(os.Args) < 2 {
		usage()
	}
	var err error
	switch os.Args[1] {
	case "layer":
		err = runLayer(os.Args[2:])
	case "finalize":
		err = runFinalize(os.Args[2:])
	case "download":
		err = runDownload(os.Args[2:])
	default:
		usage()
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "armv7 image builder:", err)
		os.Exit(1)
	}
}

func usage() {
	fmt.Fprintln(os.Stderr, "usage: armv7-image-tool layer -binary FILE -rootfs FILE -zoneinfo FILE -output FILE")
	fmt.Fprintln(os.Stderr, "       armv7-image-tool finalize -input FILE -output FILE")
	fmt.Fprintln(os.Stderr, "       armv7-image-tool download -url HTTPS_URL -output FILE")
	os.Exit(2)
}

func runDownload(args []string) error {
	fs := flag.NewFlagSet("download", flag.ContinueOnError)
	url := fs.String("url", "", "HTTPS URL to download")
	outputPath := fs.String("output", "", "destination file")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *url == "" || *outputPath == "" {
		return errors.New("download requires -url and -output")
	}
	client := &http.Client{Timeout: 10 * time.Minute}
	resp, err := client.Get(*url)
	if err != nil {
		return fmt.Errorf("download %s: %w", *url, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("download %s: unexpected HTTP status %s", *url, resp.Status)
	}
	out, err := os.OpenFile(*outputPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return fmt.Errorf("create download file: %w", err)
	}
	_, copyErr := io.Copy(out, resp.Body)
	closeErr := out.Close()
	if copyErr != nil {
		_ = os.Remove(*outputPath)
		return fmt.Errorf("save download: %w", copyErr)
	}
	if closeErr != nil {
		_ = os.Remove(*outputPath)
		return fmt.Errorf("close download file: %w", closeErr)
	}
	return nil
}

func runLayer(args []string) error {
	fs := flag.NewFlagSet("layer", flag.ContinueOnError)
	binaryPath := fs.String("binary", "", "cross-compiled linux/arm/v7 application")
	rootfsPath := fs.String("rootfs", "", "tar produced by crane export from the Alpine base image")
	zoneinfoPath := fs.String("zoneinfo", "", "Go distribution lib/time/zoneinfo.zip")
	outputPath := fs.String("output", "", "output application layer tar")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *binaryPath == "" || *rootfsPath == "" || *zoneinfoPath == "" || *outputPath == "" {
		return errors.New("layer requires -binary, -rootfs, -zoneinfo, and -output")
	}
	binary, err := os.ReadFile(*binaryPath)
	if err != nil {
		return fmt.Errorf("read application binary: %w", err)
	}
	rootfs, err := os.Open(*rootfsPath)
	if err != nil {
		return fmt.Errorf("open base rootfs: %w", err)
	}
	baseFiles, hasWget, err := readBaseFiles(rootfs)
	closeErr := rootfs.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	if !hasWget {
		return errors.New("Alpine base image does not contain usr/bin/wget required by the Dockerfile healthcheck")
	}
	passwd, err := ensureAccount(baseFiles["etc/passwd"], "daohang", "10001:10001:daohang:/nonexistent:/sbin/nologin", 10001)
	if err != nil {
		return fmt.Errorf("prepare /etc/passwd: %w", err)
	}
	group, err := ensureAccount(baseFiles["etc/group"], "daohang", "10001:", 10001)
	if err != nil {
		return fmt.Errorf("prepare /etc/group: %w", err)
	}
	caBundle, ok := baseFiles["etc/ssl/certs/ca-certificates.crt"]
	if !ok || len(caBundle) == 0 {
		return errors.New("Alpine base rootfs is missing etc/ssl/certs/ca-certificates.crt")
	}
	shanghai, err := readShanghai(*zoneinfoPath)
	if err != nil {
		return err
	}

	out, err := os.OpenFile(*outputPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return fmt.Errorf("create application layer: %w", err)
	}
	tw := tar.NewWriter(out)
	dirs := []struct {
		name string
		mode int64
		uid  int
		gid  int
	}{
		{"app", 0o755, 10001, 10001},
		{"app/data", 0o755, 10001, 10001},
		{"etc", 0o755, 0, 0},
		{"etc/ssl", 0o755, 0, 0},
		{"etc/ssl/certs", 0o755, 0, 0},
		{"usr", 0o755, 0, 0},
		{"usr/share", 0o755, 0, 0},
		{"usr/share/zoneinfo", 0o755, 0, 0},
		{"usr/share/zoneinfo/Asia", 0o755, 0, 0},
	}
	for _, d := range dirs {
		h := &tar.Header{Name: d.name, Mode: d.mode, Uid: d.uid, Gid: d.gid, Typeflag: tar.TypeDir, ModTime: time.Unix(0, 0), Format: tar.FormatUSTAR}
		if err := tw.WriteHeader(h); err != nil {
			return closeTarWithError(tw, out, err)
		}
	}
	files := []struct {
		name string
		data []byte
		mode int64
		uid  int
		gid  int
	}{
		{"app/daohang", binary, 0o755, 10001, 10001},
		{"etc/passwd", passwd, 0o644, 0, 0},
		{"etc/group", group, 0o644, 0, 0},
		{"etc/ssl/cert.pem", caBundle, 0o644, 0, 0},
		{"etc/ssl/certs/ca-certificates.crt", caBundle, 0o644, 0, 0},
		{"usr/share/zoneinfo/Asia/Shanghai", shanghai, 0o644, 0, 0},
		{"etc/localtime", shanghai, 0o644, 0, 0},
	}
	for _, f := range files {
		h := &tar.Header{Name: f.name, Mode: f.mode, Uid: f.uid, Gid: f.gid, Size: int64(len(f.data)), Typeflag: tar.TypeReg, ModTime: time.Unix(0, 0), Format: tar.FormatUSTAR}
		if err := tw.WriteHeader(h); err != nil {
			return closeTarWithError(tw, out, err)
		}
		if _, err := tw.Write(f.data); err != nil {
			return closeTarWithError(tw, out, err)
		}
	}
	if err := tw.Close(); err != nil {
		_ = out.Close()
		return err
	}
	if err := out.Close(); err != nil {
		return err
	}
	fmt.Printf("Application layer created (%d-byte ARMv7 binary).\n", len(binary))
	return nil
}

func readBaseFiles(r io.Reader) (map[string][]byte, bool, error) {
	tr := tar.NewReader(r)
	wanted := map[string]bool{
		"etc/passwd":                        true,
		"etc/group":                         true,
		"etc/ssl/certs/ca-certificates.crt": true,
	}
	files := make(map[string][]byte, len(wanted))
	hasWget := false
	for {
		h, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, false, fmt.Errorf("read Alpine rootfs tar: %w", err)
		}
		name := strings.TrimPrefix(path.Clean(strings.TrimPrefix(h.Name, "./")), "/")
		if name == "usr/bin/wget" && h.Typeflag != tar.TypeDir {
			hasWget = true
		}
		if !wanted[name] || h.Typeflag == tar.TypeDir {
			continue
		}
		data, err := io.ReadAll(tr)
		if err != nil {
			return nil, false, fmt.Errorf("read Alpine %s: %w", name, err)
		}
		files[name] = data
	}
	for name := range wanted {
		if _, ok := files[name]; !ok {
			return nil, false, fmt.Errorf("Alpine rootfs is missing %s", name)
		}
	}
	return files, hasWget, nil
}

func ensureAccount(contents []byte, name, rest string, id int) ([]byte, error) {
	lines := strings.Split(strings.TrimRight(string(contents), "\r\n"), "\n")
	for _, line := range lines {
		fields := strings.Split(line, ":")
		if len(fields) < 3 {
			continue
		}
		if fields[0] == name {
			want := name + ":x:" + rest
			if line != want {
				return nil, fmt.Errorf("account %q already exists with unexpected entry %q", name, line)
			}
			return []byte(strings.Join(lines, "\n") + "\n"), nil
		}
		var existingID int
		if _, err := fmt.Sscanf(fields[2], "%d", &existingID); err == nil && existingID == id {
			return nil, fmt.Errorf("numeric id %d is already assigned to %q", id, fields[0])
		}
	}
	if len(lines) == 1 && lines[0] == "" {
		lines = nil
	}
	lines = append(lines, name+":x:"+rest)
	return []byte(strings.Join(lines, "\n") + "\n"), nil
}

func readShanghai(zoneinfoPath string) ([]byte, error) {
	zr, err := zip.OpenReader(zoneinfoPath)
	if err != nil {
		return nil, fmt.Errorf("open Go zoneinfo database: %w", err)
	}
	defer zr.Close()
	for _, f := range zr.File {
		if f.Name != "Asia/Shanghai" {
			continue
		}
		r, err := f.Open()
		if err != nil {
			return nil, err
		}
		data, readErr := io.ReadAll(r)
		closeErr := r.Close()
		if readErr != nil {
			return nil, readErr
		}
		if closeErr != nil {
			return nil, closeErr
		}
		return data, nil
	}
	return nil, errors.New("Asia/Shanghai is missing from the Go zoneinfo database")
}

func closeTarWithError(tw *tar.Writer, out *os.File, cause error) error {
	_ = tw.Close()
	_ = out.Close()
	return cause
}

func runFinalize(args []string) error {
	fs := flag.NewFlagSet("finalize", flag.ContinueOnError)
	inputPath := fs.String("input", "", "Docker archive produced by crane append")
	outputPath := fs.String("output", "", "destination gzip-compressed Docker archive")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *inputPath == "" || *outputPath == "" {
		return errors.New("finalize requires -input and -output")
	}
	input, err := os.ReadFile(*inputPath)
	if err != nil {
		return fmt.Errorf("read crane archive: %w", err)
	}
	entries, err := readTarEntries(input)
	if err != nil {
		return err
	}
	manifestIndex := -1
	for i := range entries {
		if cleanTarName(entries[i].header.Name) == "manifest.json" {
			manifestIndex = i
			break
		}
	}
	if manifestIndex < 0 {
		return errors.New("crane output is missing Docker manifest.json")
	}
	var manifest []map[string]any
	if err := json.Unmarshal(entries[manifestIndex].data, &manifest); err != nil {
		return fmt.Errorf("parse Docker manifest: %w", err)
	}
	if len(manifest) != 1 {
		return fmt.Errorf("expected one image in archive, got %d", len(manifest))
	}
	if !hasString(manifest[0]["RepoTags"], "daohang:armv7") {
		return errors.New("crane archive does not contain tag daohang:armv7")
	}
	oldConfigPath, ok := manifest[0]["Config"].(string)
	if !ok || oldConfigPath == "" {
		return errors.New("Docker manifest has no config path")
	}
	configIndex := -1
	for i := range entries {
		if cleanTarName(entries[i].header.Name) == cleanTarName(oldConfigPath) {
			configIndex = i
			break
		}
	}
	if configIndex < 0 {
		return errors.New("Docker config blob is missing from archive")
	}
	var config map[string]any
	if err := json.Unmarshal(entries[configIndex].data, &config); err != nil {
		return fmt.Errorf("parse image config: %w", err)
	}
	configureImage(&config)
	configBytes, err := json.Marshal(config)
	if err != nil {
		return err
	}
	digest := sha256.Sum256(configBytes)
	newConfigPath := hex.EncodeToString(digest[:]) + ".json"
	manifest[0]["Config"] = newConfigPath
	manifestBytes, err := json.Marshal(manifest)
	if err != nil {
		return err
	}
	entries[configIndex].header.Name = newConfigPath
	entries[configIndex].data = configBytes
	entries[manifestIndex].data = manifestBytes

	var raw bytes.Buffer
	tw := tar.NewWriter(&raw)
	for _, e := range entries {
		h := cloneTarHeader(e.header)
		h.Size = int64(len(e.data))
		if err := tw.WriteHeader(h); err != nil {
			return fmt.Errorf("write Docker archive header %q: %w", h.Name, err)
		}
		if _, err := tw.Write(e.data); err != nil {
			return fmt.Errorf("write Docker archive entry %q: %w", h.Name, err)
		}
	}
	if err := tw.Close(); err != nil {
		return err
	}
	if err := verifyArchive(raw.Bytes()); err != nil {
		return fmt.Errorf("verify assembled image: %w", err)
	}
	var compressed bytes.Buffer
	gz, err := gzip.NewWriterLevel(&compressed, gzip.BestCompression)
	if err != nil {
		return err
	}
	if _, err := gz.Write(raw.Bytes()); err != nil {
		return err
	}
	if err := gz.Close(); err != nil {
		return err
	}
	out, err := os.OpenFile(*outputPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o644)
	if err != nil {
		return fmt.Errorf("create output archive without overwriting an existing file: %w", err)
	}
	if _, err := out.Write(compressed.Bytes()); err != nil {
		_ = out.Close()
		_ = os.Remove(*outputPath)
		return err
	}
	if err := out.Close(); err != nil {
		_ = os.Remove(*outputPath)
		return err
	}
	fmt.Printf("Verified Docker archive: linux/arm/v7, daohang:armv7 (%d layers).\n", len(toStrings(manifest[0]["Layers"])))
	return nil
}

func configureImage(config *map[string]any) {
	c := *config
	c["os"] = "linux"
	c["architecture"] = "arm"
	c["variant"] = "v7"
	containerConfig, ok := c["config"].(map[string]any)
	if !ok {
		containerConfig = make(map[string]any)
		c["config"] = containerConfig
	}
	containerConfig["User"] = "10001:10001"
	containerConfig["Entrypoint"] = []string{"/app/daohang"}
	delete(containerConfig, "Cmd")
	containerConfig["WorkingDir"] = "/app"
	env := toStrings(containerConfig["Env"])
	env = setEnv(env, "LISTEN_ADDR", "0.0.0.0:8080")
	env = setEnv(env, "TZ", "Asia/Shanghai")
	containerConfig["Env"] = env
	containerConfig["ExposedPorts"] = map[string]any{"8080/tcp": map[string]any{}}
	containerConfig["Volumes"] = map[string]any{"/app/data": map[string]any{}}
	containerConfig["Healthcheck"] = map[string]any{
		"Test":        []string{"CMD-SHELL", "wget -q -O /dev/null http://127.0.0.1:8080/login || exit 1"},
		"Interval":    int64(30 * time.Second),
		"Timeout":     int64(3 * time.Second),
		"StartPeriod": int64(5 * time.Second),
		"Retries":     3,
	}
	history, _ := c["history"].([]any)
	history = append(history, map[string]any{
		"created":     time.Now().UTC().Format(time.RFC3339Nano),
		"created_by":  "Dockerfile: configure ARMv7 runtime image",
		"empty_layer": true,
	})
	c["history"] = history
}

func setEnv(env []string, key, value string) []string {
	prefix := key + "="
	for i, item := range env {
		if strings.HasPrefix(item, prefix) {
			env[i] = prefix + value
			return env
		}
	}
	return append(env, prefix+value)
}

func toStrings(value any) []string {
	items, _ := value.([]any)
	out := make([]string, 0, len(items))
	for _, item := range items {
		if s, ok := item.(string); ok {
			out = append(out, s)
		}
	}
	return out
}

func validateHistory(value any, layerCount int) error {
	if value == nil {
		return nil
	}
	history, ok := value.([]any)
	if !ok {
		return errors.New("image config history is not an array")
	}
	if len(history) == 0 {
		return nil
	}
	nonEmptyLayers := 0
	for i, item := range history {
		entry, ok := item.(map[string]any)
		if !ok {
			return fmt.Errorf("image config history entry %d is not an object", i)
		}
		if emptyLayer, ok := entry["empty_layer"].(bool); ok && emptyLayer {
			continue
		}
		nonEmptyLayers++
	}
	if nonEmptyLayers != layerCount {
		return fmt.Errorf("image config has %d non-empty history entries for %d layers", nonEmptyLayers, layerCount)
	}
	return nil
}

func hasString(value any, wanted string) bool {
	for _, s := range toStrings(value) {
		if s == wanted {
			return true
		}
	}
	return false
}

func cleanTarName(name string) string {
	return strings.TrimPrefix(path.Clean(strings.TrimPrefix(name, "./")), "/")
}

func cloneTarHeader(h *tar.Header) *tar.Header {
	copyHeader := *h
	if h.PAXRecords != nil {
		copyHeader.PAXRecords = make(map[string]string, len(h.PAXRecords))
		for key, value := range h.PAXRecords {
			copyHeader.PAXRecords[key] = value
		}
	}
	if h.Xattrs != nil {
		copyHeader.Xattrs = make(map[string]string, len(h.Xattrs))
		for key, value := range h.Xattrs {
			copyHeader.Xattrs[key] = value
		}
	}
	return &copyHeader
}

func readTarEntries(data []byte) ([]tarEntry, error) {
	tr := tar.NewReader(bytes.NewReader(data))
	var entries []tarEntry
	for {
		h, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, fmt.Errorf("read Docker archive: %w", err)
		}
		copyHeader := cloneTarHeader(h)
		contents, err := io.ReadAll(tr)
		if err != nil {
			return nil, fmt.Errorf("read Docker archive entry %q: %w", h.Name, err)
		}
		entries = append(entries, tarEntry{header: copyHeader, data: contents})
	}
	return entries, nil
}

func verifyArchive(data []byte) error {
	entries, err := readTarEntries(data)
	if err != nil {
		return err
	}
	byName := make(map[string][]byte, len(entries))
	for _, e := range entries {
		byName[cleanTarName(e.header.Name)] = e.data
	}
	var manifest []map[string]any
	if err := json.Unmarshal(byName["manifest.json"], &manifest); err != nil {
		return fmt.Errorf("parse manifest: %w", err)
	}
	if len(manifest) != 1 || !hasString(manifest[0]["RepoTags"], "daohang:armv7") {
		return errors.New("archive tag is not daohang:armv7")
	}
	configPath, _ := manifest[0]["Config"].(string)
	var config map[string]any
	if err := json.Unmarshal(byName[cleanTarName(configPath)], &config); err != nil {
		return fmt.Errorf("parse final config: %w", err)
	}
	if config["os"] != "linux" || config["architecture"] != "arm" || config["variant"] != "v7" {
		return errors.New("image platform is not linux/arm/v7")
	}
	containerConfig, _ := config["config"].(map[string]any)
	if containerConfig["User"] != "10001:10001" || containerConfig["WorkingDir"] != "/app" || !hasString(containerConfig["Entrypoint"], "/app/daohang") {
		return errors.New("runtime user, working directory, or entrypoint is incorrect")
	}
	layers := toStrings(manifest[0]["Layers"])
	rootfs, _ := config["rootfs"].(map[string]any)
	diffIDs := toStrings(rootfs["diff_ids"])
	if len(layers) == 0 || len(layers) != len(diffIDs) {
		return fmt.Errorf("manifest has %d layers but config has %d diff IDs", len(layers), len(diffIDs))
	}
	if err := validateHistory(config["history"], len(layers)); err != nil {
		return err
	}
	foundApp := false
	for _, layerName := range layers {
		compressed, ok := byName[cleanTarName(layerName)]
		if !ok {
			return fmt.Errorf("layer %q is missing", layerName)
		}
		gz, err := gzip.NewReader(bytes.NewReader(compressed))
		if err != nil {
			return fmt.Errorf("open layer %q: %w", layerName, err)
		}
		tr := tar.NewReader(gz)
		for {
			h, err := tr.Next()
			if err == io.EOF {
				break
			}
			if err != nil {
				_ = gz.Close()
				return fmt.Errorf("read layer %q: %w", layerName, err)
			}
			if cleanTarName(h.Name) == "app/daohang" {
				foundApp = true
				if h.Size <= 0 {
					_ = gz.Close()
					return errors.New("application binary in image layer is empty")
				}
			}
		}
		if err := gz.Close(); err != nil {
			return err
		}
	}
	if !foundApp {
		return errors.New("application binary app/daohang is missing from image layers")
	}
	return nil
}
