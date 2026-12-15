// Package chatbridge translates between the OpenAI Responses API (used by the
// Codex client) and the OpenAI Chat Completions API (used by most upstream
// providers).
//
// Two entry points make up the bridge:
//
//	Request(data []byte) ([]byte, error)
//	    Converts a Responses API request body into a Chat Completions request
//	    body that can be posted to an upstream provider.
//
//	Translate(input io.Reader, output io.Writer, model string) error
//	    Converts a Chat Completions stream (SSE or a single JSON body) into the
//	    Responses API SSE stream that the Codex client expects.
//
// The package depends on the standard library only.
//
// A gateway that fronts a Chat Completions provider for the Codex client uses
// it like this:
//
//	chatBody, err := chatbridge.Request(responsesBody)
//	if err != nil { ... }
//	resp, err := http.Post(providerURL+"/chat/completions", "application/json", bytes.NewReader(chatBody))
//	if err != nil { ... }
//	defer resp.Body.Close()
//	pr, pw := io.Pipe()
//	go func() { _, _ = io.Copy(pw, resp.Body); pw.Close() }()
//	defer pr.Close()
//	w.Header().Set("Content-Type", "text/event-stream")
//	err = chatbridge.Translate(pr, w, model)
//
// Request drops the Responses-only fields, Translate turns the Chat response
// into the Responses SSE stream that the Codex client parses, so the client
// never learns that the upstream speaks a different protocol.
package chatbridge

import "errors"

// ErrEmptyStream is returned by Translate when the upstream produced no
// usable Chat Completions payload.
var ErrEmptyStream = errors.New("chatbridge: empty chat response")
