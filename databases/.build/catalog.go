package main

import (
	"context"
	"database/sql"
	"fmt"
	"strings"

	"github.com/ClickHouse/clickhouse-go/v2"
)

type column struct {
	Name    string  `json:"name"`
	Type    string  `json:"type"`
	Null    bool    `json:"nullable"`
	Default *string `json:"default"`
	Key     bool    `json:"key"`
}
type shape struct {
	Columns []column `json:"columns"`
	Indexes []string `json:"indexes"`
	View    bool     `json:"view"`
}

func (s shape) find(name string) *column {
	for i := range s.Columns {
		if s.Columns[i].Name == name {
			return &s.Columns[i]
		}
	}
	return nil
}
func (s shape) keys() (names []string) {
	for _, col := range s.Columns {
		if col.Key {
			names = append(names, col.Name)
		}
	}
	return
}
func (p profile) quote(name string) string {
	switch p.Kind {
	case "mysql":
		return "`" + strings.ReplaceAll(name, "`", "``") + "`"
	case "clickhouse":
		return "`" + strings.NewReplacer("\\", "\\\\", "`", "\\`").Replace(name) + "`"
	case "sqlserver":
		return "[" + strings.ReplaceAll(name, "]", "]]") + "]"
	default:
		return `"` + strings.ReplaceAll(name, `"`, `""`) + `"`
	}
}
func (c *call) target() string { return c.p.quote(c.Schema) + "." + c.p.quote(c.Table) }
func (p profile) bind(n int) string {
	switch p.Kind {
	case "postgres":
		return fmt.Sprintf("$%d", n)
	case "oracle":
		return fmt.Sprintf(":%d", n)
	case "sqlserver":
		return fmt.Sprintf("@p%d", n)
	case "clickhouse":
		return fmt.Sprintf("{v%d:String}", n)
	}
	return "?"
}
func (c *call) read(ctx context.Context, conn *connection, q string, args ...any) (*sql.Rows, error) {
	if c.p.Kind == "clickhouse" && len(args) > 0 {
		params := clickhouse.Parameters{}
		for i, v := range args {
			params[fmt.Sprintf("v%d", i+1)] = fmt.Sprint(v)
		}
		ctx = clickhouse.Context(ctx, clickhouse.WithParameters(params))
		args = nil
	}
	return conn.QueryContext(ctx, q, args...)
}

// All object names used as values in catalog queries are bound parameters.
type catalogSQL struct{ databases, schemas, objects, columns, indexes string }

var catalogs = map[string]catalogSQL{
	"sqlite": {
		`SELECT 'main'`, `SELECT 'main'`,
		`SELECT name,type FROM main.sqlite_schema WHERE type IN ('table','view') AND name NOT GLOB 'sqlite_*'`,
		`SELECT name,type,CASE WHEN "notnull" OR pk THEN 0 ELSE 1 END,dflt_value,pk FROM pragma_table_xinfo(?) WHERE hidden<>1 ORDER BY cid`,
		`SELECT coalesce(s.sql,i.name || ' (' || (SELECT group_concat(name,', ') FROM pragma_index_info(i.name)) || ')') FROM pragma_index_list(?) i LEFT JOIN sqlite_schema s ON s.name=i.name`,
	},
	"postgres": {
		`SELECT datname FROM pg_database WHERE datallowconn AND NOT datistemplate ORDER BY 1`,
		`SELECT schema_name FROM information_schema.schemata ORDER BY 1`,
		`SELECT c.relname,CASE WHEN c.relkind IN ('v','m') THEN 'view' ELSE 'table' END FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relkind IN ('v','m','r','p','f') AND n.nspname=$1`,
		`SELECT a.attname,format_type(a.atttypid,a.atttypmod),CASE WHEN a.attnotnull THEN 0 ELSE 1 END,pg_get_expr(d.adbin,d.adrelid),CASE WHEN EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conrelid=c.oid AND k.contype='p' AND a.attnum=ANY(k.conkey)) THEN 1 ELSE 0 END
 FROM pg_attribute a JOIN pg_class c ON a.attrelid=c.oid JOIN pg_namespace n ON n.oid=c.relnamespace LEFT JOIN pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum WHERE n.nspname=$1 AND c.relname=$2 AND a.attnum>0 AND NOT a.attisdropped ORDER BY a.attnum`,
		`SELECT indexdef FROM pg_indexes WHERE schemaname=$1 AND tablename=$2 ORDER BY indexname`,
	},
	"mysql": {
		`SHOW DATABASES`, `SELECT DATABASE()`,
		`SELECT TABLE_NAME,IF(TABLE_TYPE LIKE '%VIEW','view','table') FROM information_schema.TABLES WHERE TABLE_SCHEMA=?`,
		`SELECT COLUMN_NAME,COLUMN_TYPE,IF(IS_NULLABLE='YES',1,0),COLUMN_DEFAULT,IF(COLUMN_KEY='PRI',1,0) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=? AND TABLE_NAME=? ORDER BY ORDINAL_POSITION`,
		`SELECT CONCAT(IF(NON_UNIQUE=0,'UNIQUE ',''),INDEX_NAME,' (',GROUP_CONCAT(COALESCE(COLUMN_NAME,'expression') ORDER BY SEQ_IN_INDEX SEPARATOR ', '),')') FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=? AND TABLE_NAME=? GROUP BY INDEX_NAME,NON_UNIQUE`,
	},
	"sqlserver": {
		`SELECT name FROM sys.databases WHERE HAS_DBACCESS(name)=1 ORDER BY name`, `SELECT name FROM sys.schemas ORDER BY name`,
		`SELECT o.name,CASE WHEN o.type='V' THEN 'view' ELSE 'table' END FROM sys.objects o JOIN sys.schemas s ON o.schema_id=s.schema_id WHERE s.name=@p1 AND o.type IN ('U','V')`,
		`SELECT c.name,TYPE_NAME(c.user_type_id),CAST(c.is_nullable AS int),OBJECT_DEFINITION(c.default_object_id),CASE WHEN EXISTS(SELECT 1 FROM sys.indexes i JOIN sys.index_columns ic ON ic.object_id=i.object_id AND ic.index_id=i.index_id WHERE i.is_primary_key=1 AND ic.object_id=c.object_id AND ic.column_id=c.column_id AND ic.key_ordinal>0) THEN 1 ELSE 0 END FROM sys.columns c JOIN sys.objects o ON o.object_id=c.object_id JOIN sys.schemas s ON o.schema_id=s.schema_id WHERE s.name=@p1 AND o.name=@p2 ORDER BY c.column_id`,
		`SELECT CONCAT(CASE WHEN i.is_unique=1 THEN 'UNIQUE ' ELSE '' END,i.name,' · ',c.name) FROM sys.indexes i JOIN sys.index_columns ic ON ic.object_id=i.object_id AND ic.index_id=i.index_id JOIN sys.columns c ON c.object_id=i.object_id AND c.column_id=ic.column_id JOIN sys.objects o ON i.object_id=o.object_id JOIN sys.schemas s ON s.schema_id=o.schema_id WHERE s.name=@p1 AND o.name=@p2 AND i.name IS NOT NULL ORDER BY i.name,ic.index_column_id`,
	},
	"oracle": {
		`SELECT SYS_CONTEXT('USERENV','SERVICE_NAME') FROM dual`, `SELECT username FROM all_users ORDER BY username`,
		`SELECT object_name,LOWER(object_type) FROM all_objects WHERE owner=:1 AND object_type IN ('TABLE','VIEW') AND subobject_name IS NULL`,
		`SELECT c.column_name,c.data_type,CASE WHEN c.nullable='Y' THEN 1 ELSE 0 END,c.data_default,CASE WHEN EXISTS(SELECT 1 FROM all_constraints k JOIN all_cons_columns a ON a.owner=k.owner AND a.constraint_name=k.constraint_name WHERE k.owner=c.owner AND k.table_name=c.table_name AND k.constraint_type='P' AND a.column_name=c.column_name) THEN 1 ELSE 0 END FROM all_tab_columns c WHERE c.owner=:1 AND c.table_name=:2 ORDER BY c.column_id`,
		`SELECT i.uniqueness || ' ' || i.index_name || ' (' || LISTAGG(c.column_name,', ') WITHIN GROUP (ORDER BY c.column_position) || ')' FROM all_indexes i JOIN all_ind_columns c ON c.index_owner=i.owner AND c.index_name=i.index_name WHERE i.table_owner=:1 AND i.table_name=:2 GROUP BY i.index_name,i.uniqueness`,
	},
	"clickhouse": {
		`SELECT name FROM system.databases ORDER BY name`, `SELECT currentDatabase()`,
		`SELECT name,if(endsWith(engine,'View'),'view','table') FROM system.tables WHERE database={v1:String}`,
		`SELECT name,type,toUInt8(startsWith(type,'Nullable(')),nullIf(default_expression,''),is_in_primary_key FROM system.columns WHERE database={v1:String} AND table={v2:String} ORDER BY position`,
		`SELECT concat(name,' ',type_full,' (',expr,')') FROM system.data_skipping_indices WHERE database={v1:String} AND table={v2:String}`,
	},
}

func (c *call) objects(conn *connection, one bool) (*sql.Rows, error) {
	q := catalogs[c.p.Kind].objects
	var args []any
	if c.p.Kind != "sqlite" {
		args = append(args, c.Schema)
	} else if c.Schema != "main" {
		return nil, invalid
	}
	if one {
		name := map[string]string{"sqlite": "name", "postgres": "c.relname", "mysql": "TABLE_NAME", "oracle": "object_name", "sqlserver": "o.name", "clickhouse": "name"}[c.p.Kind]
		args = append(args, c.Table)
		q += " AND " + name + "=" + c.p.bind(len(args))
	} else {
		q += " ORDER BY 1"
	}
	return c.read(c, conn, q, args...)
}
func (c *call) describe(conn *connection, indexes bool) (s shape, err error) {
	if c.Table == "" || c.Schema == "" || strings.ContainsRune(c.Table+c.Schema, 0) {
		return s, invalid
	}
	objects, err := c.objects(conn, true)
	if err != nil {
		return s, err
	}
	var name, kind string
	if !objects.Next() {
		objects.Close()
		if err = objects.Err(); err != nil {
			return s, err
		}
		return s, problem("The table was not found.")
	}
	err = objects.Scan(&name, &kind)
	objects.Close()
	if err != nil {
		return s, err
	}
	if name != c.Table {
		return s, invalid
	}
	s.View = kind != "table"
	ar := []any{c.Schema, c.Table}
	if c.p.Kind == "sqlite" {
		ar = ar[1:]
	}
	meta := catalogs[c.p.Kind]
	rows, err := c.read(c, conn, meta.columns, ar...)
	if err != nil {
		return s, err
	}
	defer rows.Close()
	for rows.Next() {
		var col column
		var nullable, key int
		if err = rows.Scan(&col.Name, &col.Type, &nullable, &col.Default, &key); err != nil {
			return s, err
		}
		col.Key = key != 0
		col.Null = nullable != 0
		s.Columns = append(s.Columns, col)
	}
	if err = rows.Err(); err != nil {
		return s, err
	}
	if len(s.Columns) == 0 {
		return s, problem("No columns are visible for this table.")
	}
	if !indexes {
		return s, nil
	}
	idx, err := c.read(c, conn, meta.indexes, ar...)
	if err != nil {
		return s, err
	}
	defer idx.Close()
	for idx.Next() {
		var text sql.NullString
		if err = idx.Scan(&text); err != nil {
			return s, err
		}
		if text.Valid {
			s.Indexes = append(s.Indexes, text.String)
		}
	}
	return s, idx.Err()
}

func (c *call) browse(conn *connection) error {
	meta := catalogs[c.p.Kind]
	var rows *sql.Rows
	var err error
	switch c.Level {
	case "databases":
		rows, err = c.read(c, conn, meta.databases)
	case "schemas":
		rows, err = c.read(c, conn, meta.schemas)
	case "objects":
		rows, err = c.objects(conn, false)
	case "structure", "rows":
		s, err := c.describe(conn, c.Level == "structure")
		if err != nil {
			return err
		}
		if err = c.send(object{"shape": s}); err != nil || c.Level == "structure" {
			return err
		}
		return c.page(conn, s)
	default:
		return invalid
	}
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var name, kind string
		if c.Level == "objects" {
			err = rows.Scan(&name, &kind)
		} else {
			err = rows.Scan(&name)
		}
		if err != nil {
			return err
		}
		if err = c.send(object{"name": name, "kind": kind}); err != nil {
			return err
		}
	}
	return rows.Err()
}
