//go:build windows

package schedule

import (
	"time"

	"golang.org/x/sys/windows/registry"
)

// LocalTimeZoneID returns the Windows zone key rather than its seasonal
// abbreviation, so a daylight saving transition does not look like a setting change.
func LocalTimeZoneID() string {
	key, err := registry.OpenKey(registry.LOCAL_MACHINE, `SYSTEM\CurrentControlSet\Control\TimeZoneInformation`, registry.QUERY_VALUE)
	if err == nil {
		defer key.Close()
		if value, _, e := key.GetStringValue("TimeZoneKeyName"); e == nil && value != "" {
			return value
		}
	}
	return time.Now().Location().String()
}
