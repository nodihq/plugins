package main

import (
	"context"
	"crypto/tls"
	"database/sql"
	"errors"
	"io"
	"log"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2"
	"github.com/go-sql-driver/mysql"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgconn/ctxwatch"
	"github.com/jackc/pgx/v5/stdlib"
	ora "github.com/sijms/go-ora/v2"
	"modernc.org/sqlite"
	sqlite3 "modernc.org/sqlite/lib"
)

type profile struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	Kind     string `json:"kind"`
	Host     string `json:"host"`
	Port     int    `json:"port"`
	Database string `json:"database"`
	User     string `json:"user"`
	Secret   string `json:"secret,omitempty"`
	TLS      string `json:"tls"`
	Path     string `json:"path"`
	Direct   bool   `json:"-"`
}

func (p profile) public() profile { p.Secret = ""; return p }

func (p profile) validate() error {
	switch p.Kind {
	case "sqlite":
		if !filepath.IsAbs(p.Path) || strings.HasPrefix(p.Path, `\\`) || strings.HasPrefix(p.Path, "//") || strings.ContainsRune(p.Path, 0) {
			return problem("Choose a SQLite database file.")
		}
		st, err := os.Stat(p.Path)
		if errors.Is(err, os.ErrPermission) {
			return problem("You don’t have permission to open this file.")
		}
		if err != nil || !st.Mode().IsRegular() {
			return problem("The database file was not found.")
		}
		return nil
	case "postgres", "mysql", "sqlserver", "oracle", "clickhouse":
	default:
		return invalid
	}
	if p.Host == "" || strings.ContainsAny(p.Host, " /\\?#@,()\x00") || p.Port < 1 || p.Port > 65535 {
		return problem("Enter a host and port.")
	}
	if p.TLS != "off" && p.TLS != "on" && p.TLS != "skip" {
		return invalid
	}
	if p.Kind == "oracle" && (p.Database == "" || strings.ContainsAny(p.Database, "()")) {
		return problem("Enter an Oracle service name.")
	}
	return nil
}

func (p profile) open(read, immutable bool) (*sql.DB, error) {
	if err := p.validate(); err != nil {
		return nil, err
	}
	addr := net.JoinHostPort(p.Host, strconv.Itoa(p.Port))
	var secure *tls.Config
	if p.TLS == "on" || p.TLS == "skip" {
		secure = &tls.Config{ServerName: p.Host, InsecureSkipVerify: p.TLS == "skip"}
	}
	switch p.Kind {
	case "sqlite":
		path := filepath.ToSlash(p.Path)
		if !strings.HasPrefix(path, "/") {
			path = "/" + path
		}
		q := url.Values{"mode": {"rw"}, "_pragma": {"busy_timeout(3000)", "foreign_keys(ON)", "trusted_schema(OFF)"}}
		if read {
			q.Set("mode", "ro")
			q.Add("_pragma", "query_only(ON)")
		}
		if immutable {
			q.Set("immutable", "1")
		}
		uri := url.URL{Scheme: "file", Path: path, RawQuery: q.Encode()}
		return sql.Open("sqlite", uri.String())
	case "postgres":
		cfg, err := pgx.ParseConfig("sslmode=disable")
		if err != nil {
			return nil, err
		}
		cfg.Host, cfg.Port, cfg.Database, cfg.User, cfg.Password = p.Host, uint16(p.Port), p.Database, p.User, p.Secret
		cfg.TLSConfig, cfg.Fallbacks = secure, nil
		cfg.ConnectTimeout = 12 * time.Second
		cfg.DefaultQueryExecMode = pgx.QueryExecModeExec
		if read {
			cfg.RuntimeParams["default_transaction_read_only"] = "on"
		}
		cfg.BuildContextWatcherHandler = func(conn *pgconn.PgConn) ctxwatch.Handler {
			return &pgconn.CancelRequestContextWatcherHandler{Conn: conn, DeadlineDelay: 3 * time.Second}
		}
		return stdlib.OpenDB(*cfg), nil
	case "mysql":
		cfg := mysql.NewConfig()
		cfg.Net, cfg.Addr, cfg.DBName, cfg.User, cfg.Passwd = "tcp", addr, p.Database, p.User, p.Secret
		cfg.TLS, cfg.Timeout, cfg.ClientFoundRows = secure, 12*time.Second, true
		cfg.Logger = log.New(io.Discard, "", 0)
		connector, err := mysql.NewConnector(cfg)
		if err != nil {
			return nil, err
		}
		return sql.OpenDB(connector), nil
	case "sqlserver":
		encryption := "disable"
		if secure != nil {
			encryption = "true"
		}
		q := url.Values{"database": {p.Database}, "encrypt": {encryption}, "TrustServerCertificate": {strconv.FormatBool(p.TLS == "skip")}, "dial timeout": {"12"}}
		uri := url.URL{Scheme: "sqlserver", Host: addr, User: url.UserPassword(p.User, p.Secret), RawQuery: q.Encode()}
		return sql.Open("sqlserver", uri.String())
	case "oracle":
		q := url.Values{"SSL": {strconv.FormatBool(secure != nil)}, "SSL VERIFY": {strconv.FormatBool(p.TLS != "skip")}}
		uri := url.URL{Scheme: "oracle", Host: addr, User: url.UserPassword(p.User, p.Secret), Path: "/" + p.Database, RawQuery: q.Encode()}
		connector := ora.NewConnector(uri.String()).(*ora.OracleConnector)
		if secure != nil {
			connector.WithTLSConfig(secure)
		}
		return sql.OpenDB(connector), nil
	case "clickhouse":
		return clickhouse.OpenDB(&clickhouse.Options{Addr: []string{addr}, Auth: clickhouse.Auth{Database: p.Database, Username: p.User, Password: p.Secret}, TLS: secure, DialTimeout: 12 * time.Second, Settings: clickhouse.Settings{"readonly": 1}}), nil
	}
	return nil, invalid
}

// A pinned connection prevents database/sql from replaying a statement on a different session.
type connection struct {
	*sql.Conn
	db   *sql.DB
	stop func()
}

func (s *connection) Close() {
	// No pooled session survives a tab, including any open transaction.
	if s.stop != nil {
		s.stop()
		s.stop = nil
	}
	_ = s.Conn.Close()
	_ = s.db.Close()
}
func (p profile) connect(ctx context.Context, read bool) (*connection, error) {
	ctx, cancel := context.WithTimeout(ctx, 24*time.Second)
	defer cancel()
	var err error
	immutable := false
	for attempt := 0; attempt < 2; attempt++ {
		db, e := p.open(read, immutable)
		if e != nil {
			return nil, connectionProblem(e)
		}
		db.SetMaxOpenConns(1)
		db.SetMaxIdleConns(0)
		db.SetConnMaxIdleTime(5 * time.Minute)
		conn, e := db.Conn(ctx)
		if e == nil {
			e = conn.PingContext(ctx)
			if e == nil && p.Kind == "sqlite" {
				var n int
				e = conn.QueryRowContext(ctx, "PRAGMA schema_version").Scan(&n)
			}
			if e == nil && p.Kind == "oracle" {
				// Oracle converts bound text using the session formats.
				for _, setting := range []string{
					"ALTER SESSION SET NLS_DATE_FORMAT = 'YYYY-MM-DD HH24:MI:SS'",
					"ALTER SESSION SET NLS_TIMESTAMP_FORMAT = 'YYYY-MM-DD HH24:MI:SS.FF'",
					"ALTER SESSION SET NLS_TIMESTAMP_TZ_FORMAT = 'YYYY-MM-DD HH24:MI:SS.FF TZH:TZM'",
				} {
					if _, e = conn.ExecContext(ctx, setting); e != nil {
						conn.Close()
						db.Close()
						return nil, e
					}
				}
			}
			if e == nil {
				return &connection{Conn: conn, db: db}, nil
			}
			conn.Close()
		}
		db.Close()
		err = connectionProblem(e)
		if ctx.Err() != nil {
			break
		}
		if p.Kind == "sqlite" {
			// Immutable mode ignores the WAL. Only fall back when SQLite cannot
			// open a read-only file or its sidecars, never on lock or data errors.
			var failure *sqlite.Error
			if read && p.Direct && !immutable && errors.As(e, &failure) {
				switch failure.Code() & 0xff {
				case sqlite3.SQLITE_CANTOPEN, sqlite3.SQLITE_READONLY:
					immutable = true
					continue
				}
			}
			break
		}
		if err != cannotConnect {
			break
		}
	}
	return nil, err
}

// Closing the client socket alone can leave MySQL computing a long query.
func (p profile) watchMySQL(ctx context.Context, conn *connection) func() {
	var id uint64
	if conn.QueryRowContext(ctx, "SELECT CONNECTION_ID()").Scan(&id) != nil {
		return func() {}
	}
	finished := make(chan struct{})
	stop := context.AfterFunc(ctx, func() {
		defer close(finished)
		timeout, cancel := context.WithTimeout(context.Background(), 4*time.Second)
		defer cancel()
		other, err := p.open(false, false)
		if err != nil {
			return
		}
		defer other.Close()
		killer, err := other.Conn(timeout)
		if err != nil {
			return
		}
		defer killer.Close()
		_, _ = killer.ExecContext(timeout, "KILL QUERY "+strconv.FormatUint(id, 10))
	})
	return func() {
		if !stop() {
			<-finished
		}
	}
}
