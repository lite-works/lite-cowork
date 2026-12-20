package automation

import "context"

// Run performs the declared action of an app.
func Run(ctx context.Context, desc *Descriptor, action Action, deps Deps, config Config) (Outcome, error) {
	switch action.ID {
	case "daily-news":
		return RunDailyNews(ctx, desc, action, deps, config)
	}
	return Outcome{}, ErrUnsupported
}
