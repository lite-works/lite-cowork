//go:build !windows

package schedule

import (
	"os"
	"time"
)

// LocalTimeZoneID returns the configured zone identifier where available.
func LocalTimeZoneID() string {
	if zone := os.Getenv("TZ"); zone != "" {
		return zone
	}
	return time.Now().Location().String()
}
