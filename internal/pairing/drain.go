package pairing

import (
	"errors"
	"io"
	"net/http"
	"time"
)

const (
	// bootstrapBodyLimit bounds how much of an ignored request body is
	// consumed before the bootstrap token is minted.
	bootstrapBodyLimit = maxJSONBody
	// bootstrapBodyTimeout bounds how long the host waits for the body of a
	// request whose headers already arrived.
	bootstrapBodyTimeout = 5 * time.Second
)

// consumeRequestBody reads and discards a bounded part of the request body.
//
// The bootstrap request carries no data the host uses, but the body still has
// to leave the socket before the response is written. A client that sends the
// headers first and the body afterwards would otherwise see the connection
// reset when the host answers while the body is still in flight.
//
// It reports whether the body was consumed and whether it was too large. The
// read is attempted once; a failed read is never retried.
func consumeRequestBody(w http.ResponseWriter, r *http.Request, limit int64) (ok bool, tooLarge bool) {
	if r.Body == nil {
		return true, false
	}
	controller := http.NewResponseController(w)
	_ = controller.SetReadDeadline(time.Now().Add(bootstrapBodyTimeout))
	read, err := io.CopyN(io.Discard, r.Body, limit+1)
	_ = controller.SetReadDeadline(time.Time{})
	if read > limit {
		return false, true
	}
	if err != nil && !errors.Is(err, io.EOF) {
		return false, false
	}
	return true, false
}
