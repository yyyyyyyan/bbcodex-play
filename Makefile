.PHONY: test test-browser

test:
	node --check site/app.js
	node --check site/worker.js

test-browser:
	uv run --no-project --with pytest==9.2.0 --with playwright==1.66.1 pytest tests
