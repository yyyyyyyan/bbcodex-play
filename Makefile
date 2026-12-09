.PHONY: test

test:
	node --check site/app.js
	node --check site/worker.js
