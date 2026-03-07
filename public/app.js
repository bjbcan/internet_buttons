document.addEventListener('DOMContentLoaded', () => {
    const buttonGrid = document.getElementById('buttonGrid');
    const statusDiv = document.getElementById('status');
    const loginOverlay = document.getElementById('loginOverlay');
    const loginForm = document.getElementById('loginForm');
    const loginPassword = document.getElementById('loginPassword');
    const loginError = document.getElementById('loginError');
    let updateInterval;

    // --- Auth helpers ---

    function getToken() {
        return sessionStorage.getItem('authToken') || '';
    }

    function setToken(token) {
        sessionStorage.setItem('authToken', token);
    }

    function clearToken() {
        sessionStorage.removeItem('authToken');
    }

    // Wrapper around fetch that attaches the auth header and handles 401s
    async function authFetch(url, options = {}) {
        const token = getToken();
        if (token) {
            options.headers = {
                ...options.headers,
                'Authorization': `Bearer ${token}`
            };
        }
        const response = await fetch(url, options);
        if (response.status === 401) {
            clearToken();
            showLoginOverlay();
            throw new Error('Unauthorized');
        }
        return response;
    }

    function showLoginOverlay() {
        loginOverlay.style.display = 'flex';
        loginPassword.value = '';
        loginError.style.display = 'none';
        loginPassword.focus();
        if (updateInterval) clearInterval(updateInterval);
    }

    function hideLoginOverlay() {
        loginOverlay.style.display = 'none';
        startAutoRefresh();
    }

    // Login form handler
    loginForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        loginError.style.display = 'none';
        try {
            const response = await fetch('api/login', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ password: loginPassword.value })
            });
            if (response.ok) {
                const data = await response.json();
                setToken(data.token);
                hideLoginOverlay();
                updateButtons();
                updateBlockingStatus();
            } else {
                loginError.style.display = 'block';
                loginPassword.value = '';
                loginPassword.focus();
            }
        } catch (error) {
            loginError.textContent = 'Connection error';
            loginError.style.display = 'block';
        }
    });

    // Check auth on startup
    async function checkAuth() {
        try {
            const configRes = await fetch('api/config');
            const config = await configRes.json();
            if (config.authRequired && !getToken()) {
                showLoginOverlay();
                return;
            }
            // If there's a token, verify it still works
            if (config.authRequired && getToken()) {
                const testRes = await fetch('api/getBlockingStatus', {
                    headers: { 'Authorization': `Bearer ${getToken()}` }
                });
                if (testRes.status === 401) {
                    clearToken();
                    showLoginOverlay();
                    return;
                }
            }
        } catch (error) {
            console.error('Error checking auth:', error);
        }
        // Auth passed or not required — load the app
        initializeDropdown();
        updateButtons();
        updateBlockingStatus();
        startAutoRefresh();
    }

    function startAutoRefresh() {
        if (updateInterval) clearInterval(updateInterval);
        updateInterval = setInterval(() => {
            updateButtons();
            updateBlockingStatus();
        }, 10000);
    }

    // --- Duration mode ---

    const durationToggle = document.getElementById('durationToggle');
    const durationOverlay = document.getElementById('durationOverlay');
    const durationInput = document.getElementById('durationInput');
    const durationOkBtn = document.getElementById('durationOk');
    let durationModeEnabled = sessionStorage.getItem('durationMode') === 'true';
    let pendingDurationButtonId = null; // tracks which button the overlay is for
    let activeDomainTimers = {}; // fetched from server: { domainId: { remainingMinutes } }

    function updateDurationToggleUI() {
        if (durationModeEnabled) {
            durationToggle.classList.add('active');
        } else {
            durationToggle.classList.remove('active');
        }
    }

    durationToggle.addEventListener('click', async () => {
        durationModeEnabled = !durationModeEnabled;
        sessionStorage.setItem('durationMode', durationModeEnabled);
        updateDurationToggleUI();
        hideDurationOverlay();

        // Turning OFF duration mode cancels all active timers
        if (!durationModeEnabled) {
            try {
                const response = await authFetch('api/cancelAllDomainTimers', { method: 'DELETE' });
                if (response.ok) {
                    const data = await response.json();
                    if (data.cancelled > 0) {
                        showStatus(`Duration mode off — ${data.cancelled} timer(s) cancelled`, 'info');
                    }
                    await fetchDomainTimers();
                    await updateButtons();
                }
            } catch (error) {
                console.error('Error cancelling all timers:', error);
            }
        }
    });

    function showDurationOverlay(buttonEl, domainId) {
        pendingDurationButtonId = domainId;
        durationInput.value = '120';
        durationOverlay.style.display = 'flex';

        // Position overlay centered over the button
        const rect = buttonEl.getBoundingClientRect();
        const containerRect = buttonEl.closest('.container').getBoundingClientRect();
        durationOverlay.style.top = (rect.top - containerRect.top + rect.height / 2 - durationOverlay.offsetHeight / 2) + 'px';
        durationOverlay.style.left = (rect.left - containerRect.left + rect.width / 2 - durationOverlay.offsetWidth / 2) + 'px';

        durationInput.focus();
        durationInput.select();
    }

    function hideDurationOverlay() {
        durationOverlay.style.display = 'none';
        pendingDurationButtonId = null;
    }

    // Limit input to 3 digits
    durationInput.addEventListener('input', () => {
        if (durationInput.value.length > 3) {
            durationInput.value = durationInput.value.slice(0, 3);
        }
    });

    // OK button handler
    durationOkBtn.addEventListener('click', async () => {
        if (!pendingDurationButtonId) return;
        const duration = parseInt(durationInput.value);
        if (!duration || duration < 1) {
            hideDurationOverlay();
            return;
        }

        const domainId = pendingDurationButtonId;
        // Find the current enabled state of the button (it was already toggled)
        const btn = buttonGrid.querySelector(`[data-id="${domainId}"]`);
        const currentEnabled = btn ? btn.getAttribute('data-enabled') === 'true' : true;

        hideDurationOverlay();
        showStatus(`Setting ${duration}m timer...`, 'info');

        try {
            await authFetch('api/setDomainStatus', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    id: domainId,
                    enabled: currentEnabled,
                    duration: duration
                })
            });
            console.log('Timer set response OK for domain', domainId, 'duration', duration);
            showStatus(`Timer set: will revert in ${duration} min`, 'success');
            await fetchDomainTimers();
            await updateButtons();
        } catch (error) {
            console.error('Error setting duration:', error);
            showStatus(`Error: ${error.message}`, 'error');
        }
    });

    // Enter key in duration input triggers OK
    durationInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            durationOkBtn.click();
        }
        if (e.key === 'Escape') {
            hideDurationOverlay();
        }
    });

    // Click outside overlay dismisses it
    document.addEventListener('click', (e) => {
        if (durationOverlay.style.display !== 'none' &&
            !durationOverlay.contains(e.target) &&
            !e.target.classList.contains('domain-btn')) {
            hideDurationOverlay();
        }
    });

    // Fetch active timers from server
    async function fetchDomainTimers() {
        try {
            const response = await authFetch('api/getDomainTimers');
            if (response.ok) {
                activeDomainTimers = await response.json();
            } else {
            }
        } catch (error) {
            console.error('fetchDomainTimers failed:', error);
        }
    }

    // Initialize D toggle UI
    updateDurationToggleUI();

    // Get num from dropdown or URL parameter, default to 5
    function getNum() {
        const numButtonsSelect = document.getElementById('numButtonsSelect');
        if (numButtonsSelect) {
            return parseInt(numButtonsSelect.value) || 5;
        }
        const urlParams = new URLSearchParams(window.location.search);
        const num = parseInt(urlParams.get('num'));
        return num && num > 0 ? num : 5;
    }

    // Initialize dropdown from URL parameter
    function initializeDropdown() {
        const urlParams = new URLSearchParams(window.location.search);
        const num = parseInt(urlParams.get('num'));
        const numButtonsSelect = document.getElementById('numButtonsSelect');
        if (numButtonsSelect && num && num > 0) {
            numButtonsSelect.value = num;
        }
    }

    // Function to fetch and update buttons
    async function updateButtons() {
        try {
            const num = getNum();
            const response = await authFetch(`api/getDomainStatusAll?num=${num}`);
            const data = await response.json();

            if (!response.ok) {
                throw new Error(data.error || 'Failed to fetch domain status');
            }

            // Fetch active timers
            await fetchDomainTimers();

            // Clear existing buttons
            buttonGrid.innerHTML = '';

            // Get all items from the response (already limited by backend)
            const items = Object.values(data);

            // Create buttons for each item
            items.forEach((item, index) => {
                const wrapper = document.createElement('div');
                wrapper.className = 'domain-btn-wrapper';

                const button = document.createElement('button');
                button.className = 'domain-btn';
                button.setAttribute('data-id', item.id);
                button.setAttribute('data-enabled', item.enabled);

                // Build label: comment + timer remaining if active
                let label = item.comment || `Button ${index + 1}`;
                const timerKey = String(item.id);
                const timer = activeDomainTimers[timerKey];
                console.log(`Button ${timerKey}: timer lookup =`, timer, '| keys in activeDomainTimers:', Object.keys(activeDomainTimers));
                if (timer) {
                    label += ` (${timer.remainingMinutes}m)`;
                }
                button.textContent = label;

                // Set color based on enabled status (reversed: true = red, false = green)
                if (item.enabled === true) {
                    button.classList.add('disabled');
                } else {
                    button.classList.add('enabled');
                }

                // Add click handler - calls /api/setDomainStatus with id and opposite enabled value
                button.addEventListener('click', async () => {
                    const buttonId = button.getAttribute('data-id');
                    const currentEnabled = button.getAttribute('data-enabled') === 'true';
                    const newEnabled = !currentEnabled;

                    // Disable button during request
                    button.disabled = true;
                    showStatus('Updating status...', 'info');

                    try {
                        const response = await authFetch(`api/setDomainStatus`, {
                            method: 'POST',
                            headers: {
                                'Content-Type': 'application/json'
                            },
                            body: JSON.stringify({
                                id: buttonId,
                                enabled: newEnabled
                            })
                        });

                        const data = await response.json();

                        if (response.ok) {
                            showStatus(`Status updated successfully`, 'success');
                            // Refresh buttons to show updated state
                            await updateButtons();

                            // If duration mode is ON, show the duration overlay
                            if (durationModeEnabled) {
                                // Find the freshly rendered button for this domain
                                const freshBtn = buttonGrid.querySelector(`[data-id="${buttonId}"]`);
                                if (freshBtn) {
                                    showDurationOverlay(freshBtn, buttonId);
                                }
                            }
                        } else {
                            showStatus(`Error: ${data.error || 'Failed to update status'}`, 'error');
                            button.disabled = false;
                        }
                    } catch (error) {
                        console.error('Error setting domain status:', error);
                        showStatus(`Error: ${error.message}`, 'error');
                        button.disabled = false;
                    }
                });

                wrapper.appendChild(button);

                // Add clock icon if this domain has an active timer
                if (timer) {
                    const clock = document.createElement('button');
                    clock.className = 'timer-clock';
                    clock.title = `Cancel timer (${timer.remainingMinutes}m remaining)`;
                    clock.textContent = '\u{1F554}';
                    clock.addEventListener('click', async (e) => {
                        e.stopPropagation();
                        clock.disabled = true;
                        try {
                            await authFetch(`api/cancelDomainTimer/${String(item.id)}`, { method: 'DELETE' });
                            showStatus('Timer cancelled', 'success');
                            await fetchDomainTimers();
                            await updateButtons();
                        } catch (error) {
                            console.error('Error cancelling timer:', error);
                            showStatus(`Error: ${error.message}`, 'error');
                        }
                    });
                    wrapper.appendChild(clock);
                }

                buttonGrid.appendChild(wrapper);
            });

            showStatus('Status updated', 'success');
        } catch (error) {
            console.error('Error updating buttons:', error);
            showStatus(`Error: ${error.message}`, 'error');
        }
    }

    // Blocking status component
    const blockingStatusContainer = document.getElementById('blockingStatusContainer');
    const blockingStatusDisplay = document.getElementById('blockingStatusDisplay');
    const timerOptions = document.getElementById('timerOptions');
    let currentBlockingStatus = { blocking: false, timer: 0 };

    // Function to fetch and update blocking status
    async function updateBlockingStatus() {
        try {
            const response = await authFetch('api/getBlockingStatus');
            const data = await response.json();
            
            if (response.ok) {
                currentBlockingStatus = data;
                
                if (data.blocking === false) {
                    // Disabled - show timer rounded down to nearest minute, light red background
                    const minutes = Math.floor(data.timer / 60);
                    const displayText = `Adblocking disabled: ${minutes} min`;
                    let statusText = blockingStatusDisplay.querySelector('.blocking-status-text');
                    if (!statusText) {
                        statusText = document.createElement('span');
                        statusText.className = 'blocking-status-text';
                        blockingStatusDisplay.insertBefore(statusText, timerOptions);
                    }
                    statusText.textContent = displayText;
                    blockingStatusDisplay.className = 'blocking-status-display disabled-status';
                    timerOptions.style.display = 'none';
                    blockingStatusDisplay.classList.remove('darkened');
                    // Hide button grid when blocking is disabled
                    buttonGrid.style.display = 'none';
                } else {
                    // Enabled - show enabled status
                    let statusText = blockingStatusDisplay.querySelector('.blocking-status-text');
                    if (!statusText) {
                        statusText = document.createElement('span');
                        statusText.className = 'blocking-status-text';
                        blockingStatusDisplay.insertBefore(statusText, timerOptions);
                    }
                    statusText.textContent = 'Adblocking Enabled';
                    blockingStatusDisplay.className = 'blocking-status-display enabled-status';
                    timerOptions.style.display = 'none';
                    blockingStatusDisplay.classList.remove('darkened');
                    // Show button grid when blocking is enabled
                    buttonGrid.style.display = 'grid';
                }
            }
        } catch (error) {
            console.error('Error fetching blocking status:', error);
        }
    }

    // Function to set blocking status
    async function setBlockingStatus(blocking, timer) {
        try {
            const response = await authFetch('api/setBlockingStatus', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    blocking: blocking,
                    timer: timer
                })
            });
            
            const data = await response.json();
            
            if (response.ok) {
                showStatus('Blocking status updated successfully', 'success');
                await updateBlockingStatus();
            } else {
                showStatus(`Error: ${data.error || 'Failed to update blocking status'}`, 'error');
            }
        } catch (error) {
            console.error('Error setting blocking status:', error);
            showStatus(`Error: ${error.message}`, 'error');
        }
    }

    // Handle click on blocking status display
    blockingStatusDisplay.addEventListener('click', () => {
        if (currentBlockingStatus.blocking === false) {
            // Disabled - re-enable indefinitely
            setBlockingStatus(true, 0);
        } else {
            // Enabled - show timer options
            const isVisible = timerOptions.style.display !== 'none';
            if (isVisible) {
                timerOptions.style.display = 'none';
                blockingStatusDisplay.classList.remove('darkened');
            } else {
                timerOptions.style.display = 'flex';
                blockingStatusDisplay.classList.add('darkened');
            }
        }
    });

    // Handle timer option clicks
    const timerOptionLinks = document.querySelectorAll('.timer-option-link');
    timerOptionLinks.forEach(link => {
        link.addEventListener('click', async (e) => {
            e.preventDefault();
            const timer = parseInt(link.getAttribute('data-timer'));
            await setBlockingStatus(false, timer);
            timerOptions.style.display = 'none';
            blockingStatusDisplay.classList.remove('darkened');
        });
    });

    // Hide timer options when clicking outside
    document.addEventListener('click', (e) => {
        if (!blockingStatusContainer.contains(e.target)) {
            timerOptions.style.display = 'none';
            blockingStatusDisplay.classList.remove('darkened');
        }
    });

    // Footer dropdown handler
    const numButtonsSelect = document.getElementById('numButtonsSelect');
    if (numButtonsSelect) {
        numButtonsSelect.addEventListener('change', () => {
            const num = parseInt(numButtonsSelect.value);
            // Update URL parameter
            const url = new URL(window.location);
            url.searchParams.set('num', num);
            window.history.pushState({}, '', url);
            // Refresh buttons
            updateButtons();
        });
    }

    // Initial load — check auth first, then initialize
    checkAuth();

    function showStatus(message, type) {
        // Save the link before clearing content
        const existingLink = statusDiv.querySelector('.status-link');
        const link = existingLink || (() => {
            const newLink = document.createElement('a');
            newLink.href = 'https://pi.hole/admin/queries';
            newLink.className = 'status-link';
            newLink.target = '_blank';
            newLink.textContent = '>';
            return newLink;
        })();
        
        // Set the message text (this removes all children including the link)
        statusDiv.textContent = message;
        statusDiv.className = `status-message ${type}`;
        
        // Re-add the link
        statusDiv.appendChild(link);
    }

    // Cleanup interval on page unload
    window.addEventListener('beforeunload', () => {
        if (updateInterval) {
            clearInterval(updateInterval);
        }
    });
});

