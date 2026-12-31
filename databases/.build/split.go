package main

import (
	"regexp"
	"strings"
)

type statement struct {
	text, verb  string
	returnsRows bool
}

var dollar = regexp.MustCompile(`^\$(?:[a-zA-Z_][a-zA-Z_0-9]*)?\$`)

func ident(b byte) bool {
	return b == '_' || b >= 'a' && b <= 'z' || b >= 'A' && b <= 'Z' || b >= '0' && b <= '9' || b >= 128
}

// Split only at delimiters outside literals, identifiers and comments. Collect
// top-level tokens at the same time to distinguish Exec from row-returning SQL.
func split(text, kind string) []statement {
	var list []statement
	var words []string
	begin, depth := 0, 0
	content := false
	flush := func(end, next int) {
		if content {
			verb := ""
			if len(words) > 0 {
				verb = words[0]
			}
			returning := false
			for _, w := range words {
				if verb == "WITH" {
					switch w {
					case "SELECT", "INSERT", "UPDATE", "DELETE", "MERGE":
						verb = w
					}
				}
				if w == "RETURNING" || w == "OUTPUT" {
					returning = true
				}
			}
			switch verb {
			case "SELECT", "VALUES", "SHOW", "EXPLAIN", "DESCRIBE", "DESC", "PRAGMA", "TABLE", "WITH", "CALL", "EXEC", "EXECUTE", "LIST", "FETCH", "DBCC", "":
				returning = true
			}
			list = append(list, statement{strings.TrimSpace(text[begin:end]), verb, returning})
		}
		begin, depth, words, content = next, 0, nil, false
	}
	block := func() bool {
		if len(words) == 0 {
			return false
		}
		if kind == "oracle" && (words[0] == "DECLARE" || words[0] == "BEGIN") {
			return true
		}
		if words[0] != "CREATE" && words[0] != "ALTER" {
			return false
		}
		for _, w := range words[1:] {
			switch w {
			case "OR", "REPLACE", "TEMP", "TEMPORARY":
				continue
			case "TRIGGER":
				return kind == "oracle" || kind == "sqlserver" || kind == "sqlite" && words[len(words)-1] != "END"
			case "FUNCTION", "PROCEDURE", "PROC", "PACKAGE", "TYPE":
				return kind == "oracle" || kind == "sqlserver"
			}
			break
		}
		return false
	}
	for i := 0; i < len(text); {
		if (kind == "oracle" || kind == "sqlserver") && (i == 0 || text[i-1] == '\n') {
			end := strings.IndexByte(text[i:], '\n')
			if end < 0 {
				end = len(text) - i
			}
			line := strings.TrimSpace(text[i : i+end])
			if kind == "oracle" && line == "/" || kind == "sqlserver" && strings.EqualFold(line, "GO") {
				flush(i, i+end)
				i += end
				continue
			}
		}
		b := text[i]
		if b <= ' ' {
			i++
			continue
		}
		if strings.HasPrefix(text[i:], "--") || b == '#' && kind == "mysql" {
			for i < len(text) && text[i] != '\n' {
				i++
			}
			continue
		}
		if strings.HasPrefix(text[i:], "/*") {
			i += 2
			nest := 1
			for nest > 0 && i < len(text) {
				switch {
				case strings.HasPrefix(text[i:], "/*"):
					nest++
					i += 2
				case strings.HasPrefix(text[i:], "*/"):
					nest--
					i += 2
				default:
					i++
				}
			}
			continue
		}
		if b == ';' && !block() {
			flush(i, i+1)
			i++
			continue
		}
		content = true
		if b == '$' && kind == "postgres" {
			if tag := dollar.FindString(text[i:]); tag != "" {
				i += len(tag)
				end := strings.Index(text[i:], tag)
				if end < 0 {
					i = len(text)
				} else {
					i += end + len(tag)
				}
				continue
			}
		}
		if kind == "oracle" && (b == 'Q' || b == 'q') && i+2 < len(text) && text[i+1] == '\'' {
			stop := text[i+2]
			if paired := map[byte]byte{'[': ']', '(': ')', '{': '}', '<': '>'}[stop]; paired != 0 {
				stop = paired
			}
			i += 3
			for i < len(text) && !(text[i] == stop && i+1 < len(text) && text[i+1] == '\'') {
				i++
			}
			i = min(i+2, len(text))
			continue
		}
		if b == '\'' || b == '"' || b == '`' || b == '[' && (kind == "sqlserver" || kind == "sqlite") {
			stop := b
			if b == '[' {
				stop = ']'
			}
			escapes := kind == "mysql" || kind == "clickhouse" || kind == "postgres" && i > 0 && (text[i-1] == 'E' || text[i-1] == 'e')
			i++
			for i < len(text) {
				if text[i] == '\\' && escapes {
					i = min(i+2, len(text))
					continue
				}
				if text[i] == stop {
					i++
					if i == len(text) || text[i] != stop {
						break
					}
				}
				i++
			}
			continue
		}
		if ident(b) {
			start := i
			for i < len(text) && (ident(text[i]) || text[i] == '$') {
				i++
			}
			if depth == 0 {
				words = append(words, strings.ToUpper(text[start:i]))
			}
			continue
		}
		if b == '(' {
			depth++
		} else if b == ')' && depth > 0 {
			depth--
		}
		i++
	}
	flush(len(text), len(text))
	return list
}
