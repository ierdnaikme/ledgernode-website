// Package specenc holds the encodings that spec/conventions.md defines: framing, canonical
// base64url, identifiers, keys, origins, labels, strict JSON parsing and the error type that every
// spec package returns.
package specenc

import (
	"errors"
	"fmt"
)

// Error is a spec rejection. Code is the stable string from the spec's Constants tables, and tests
// compare codes, never messages. Table and Row are set for mirror.constraint and name the table and
// the zero-based row index where the SQLite load failed.
type Error struct {
	Code   string
	Detail string
	Table  string
	Row    int
}

func (e *Error) Error() string {
	text := e.Code
	if e.Table != "" {
		text = fmt.Sprintf("%s (%s row %d)", text, e.Table, e.Row)
	}
	if e.Detail != "" {
		text += ": " + e.Detail
	}

	return text
}

// Errorf returns an *Error with a code and a formatted detail. The detail is for logs and humans.
func Errorf(code, format string, args ...any) *Error {
	return &Error{Code: code, Detail: fmt.Sprintf(format, args...)}
}

// CodeOf returns the code of the first *Error in err's chain, or "" if there is none.
func CodeOf(err error) string {
	var e *Error
	if errors.As(err, &e) {
		return e.Code
	}

	return ""
}
