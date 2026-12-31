// Comments and anonymous emoji reactions for article pages.
// Loads state from the comments worker, signs users in through GitHub or
// Google, and stores a random visitor id so reactions can be deduplicated.
(function () {
  'use strict';

  var root = document.querySelector('[data-comments]');
  if (!root) return;

  var apiBase = (root.getAttribute('data-api-base') || '').replace(/\/+$/, '');
  if (!apiBase) {
    apiBase = location.hostname === 'localhost' || location.hostname === '127.0.0.1'
      ? 'http://localhost:8787'
      : 'https://comments.tomrochette.com';
  }
  var post = root.getAttribute('data-post') || location.pathname;
  var visitorId = getVisitorId();

  var EXTRA_PICKER_EMOJIS = [
    '👀', '🔥', '🚀', '💯', '😂', '😍', '🙌', '👏', '🙏',
    '💡', '✅', '❌', '🐛', '✨', '🤯', '😢', '🤝', '💬'
  ];

  var reactionsEl = root.querySelector('[data-comments-reactions]');
  var pickerEl = root.querySelector('[data-comments-picker]');
  var pickerGridEl = root.querySelector('[data-comments-picker-grid]');
  var pickerFormEl = root.querySelector('[data-comments-picker-form]');
  var emojiInputEl = root.querySelector('[data-comments-emoji-input]');
  var authEl = root.querySelector('[data-comments-auth]');
  var listEl = root.querySelector('[data-comments-list]');
  var formEl = root.querySelector('[data-comments-form]');
  var bodyEl = root.querySelector('[data-comments-body]');
  var submitEl = root.querySelector('[data-comments-submit]');
  var statusEl = root.querySelector('[data-comments-status]');
  var reactionStatusEl = root.querySelector('[data-comments-reaction-status]');

  var state = {
    user: null,
    providers: [],
    suggested: [],
    counts: {},
    reacted: [],
    comments: [],
    pendingEmoji: null,
    pickerOpen: false
  };

  function getVisitorId() {
    try {
      var storeKey = 'comments_visitor_id';
      var existing = window.localStorage.getItem(storeKey);
      if (existing) return existing;
      var generated;
      if (window.crypto && typeof window.crypto.randomUUID === 'function') {
        generated = window.crypto.randomUUID();
      } else {
        generated = 'v-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12);
      }
      window.localStorage.setItem(storeKey, generated);
      return generated;
    } catch (error) {
      return '';
    }
  }

  function errorMessage(code, status) {
    switch (code) {
      case 'authentication_required':
        return 'Sign in to leave a comment.';
      case 'invalid_comment':
        return 'Write a comment before posting, and keep it under the size limit.';
      case 'invalid_post':
        return 'This article cannot receive comments.';
      case 'invalid_emoji':
        return 'Enter a single emoji.';
      case 'origin_not_allowed':
        return 'This site is not allowed to post here.';
      case 'server_not_configured':
        return 'Comments are not set up yet.';
      default:
        return status >= 500
          ? 'The comments service is unavailable right now.'
          : 'The request could not be completed.';
    }
  }

  async function request(path, options) {
    var requestOptions = options || {};
    var headers = { Accept: 'application/json' };
    if (visitorId) headers['X-Visitor-Id'] = visitorId;
    var init = {
      method: requestOptions.method || 'GET',
      headers: headers,
      credentials: 'include'
    };
    if (Object.prototype.hasOwnProperty.call(requestOptions, 'body')) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(requestOptions.body);
    }
    var response;
    try {
      response = await window.fetch(apiBase + path, init);
    } catch (error) {
      throw new Error('Could not reach the comments service. Try again later.');
    }
    var data = null;
    try {
      data = await response.json();
    } catch (error) {
      data = null;
    }
    if (!response.ok) {
      var code = data && typeof data.error === 'string' ? data.error : '';
      var requestError = new Error(errorMessage(code, response.status));
      requestError.status = response.status;
      throw requestError;
    }
    return data || {};
  }

  function clearNode(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function createElement(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function safeHttpUrl(value) {
    if (typeof value !== 'string' || !value) return '';
    try {
      var url = new URL(value, location.href);
      if (url.protocol === 'https:' || url.protocol === 'http:') return url.href;
    } catch (error) {
      return '';
    }
    return '';
  }

  function updateStatusElement(element, message, isError) {
    if (!element) return;
    element.textContent = message || '';
    if (isError) {
      element.setAttribute('data-state', 'error');
    } else {
      element.removeAttribute('data-state');
    }
  }

  function setStatus(message, isError) {
    updateStatusElement(statusEl, message, isError);
  }

  function setReactionStatus(message, isError) {
    updateStatusElement(reactionStatusEl, message, isError);
  }

  function applyReactions(data) {
    state.suggested = Array.isArray(data.suggested) ? data.suggested.slice() : [];
    state.counts = data.counts && typeof data.counts === 'object' ? data.counts : {};
    state.reacted = Array.isArray(data.reacted) ? data.reacted.slice() : [];
    renderReactions();
  }

  function reactionEmojis() {
    var list = [];
    var seen = {};
    function add(emoji) {
      if (typeof emoji !== 'string' || !emoji || seen[emoji]) return;
      seen[emoji] = true;
      list.push(emoji);
    }
    state.suggested.forEach(add);
    Object.keys(state.counts).forEach(function (emoji) {
      if ((state.counts[emoji] || 0) > 0) add(emoji);
    });
    state.reacted.forEach(add);
    return list;
  }

  function renderReactions() {
    if (!reactionsEl) return;
    clearNode(reactionsEl);
    reactionEmojis().forEach(function (emoji) {
      var count = state.counts[emoji] || 0;
      var pressed = state.reacted.indexOf(emoji) !== -1;
      var button = createElement('button', 'comments-reaction');
      button.type = 'button';
      button.setAttribute('aria-pressed', pressed ? 'true' : 'false');
      button.setAttribute(
        'aria-label',
        (pressed ? 'Remove your ' : 'React with ') + emoji + ', ' + count +
          (count === 1 ? ' reaction' : ' reactions')
      );
      button.disabled = state.pendingEmoji !== null;
      var emojiSpan = createElement('span', 'comments-reaction-emoji', emoji);
      emojiSpan.setAttribute('aria-hidden', 'true');
      var countSpan = createElement('span', 'comments-reaction-count', String(count));
      countSpan.setAttribute('aria-hidden', 'true');
      button.appendChild(emojiSpan);
      button.appendChild(countSpan);
      button.addEventListener('click', function () {
        toggleReaction(emoji);
      });
      reactionsEl.appendChild(button);
    });
    var addButton = createElement('button', 'comments-reaction comments-reaction-add', '+ Add');
    addButton.type = 'button';
    addButton.setAttribute('aria-label', 'Add a reaction');
    addButton.setAttribute('aria-expanded', state.pickerOpen ? 'true' : 'false');
    addButton.disabled = state.pendingEmoji !== null;
    addButton.addEventListener('click', function () {
      setPickerOpen(!state.pickerOpen);
    });
    reactionsEl.appendChild(addButton);
    renderPicker();
  }

  function renderPicker() {
    if (!pickerEl) return;
    pickerEl.hidden = !state.pickerOpen;
    if (!pickerGridEl) return;
    clearNode(pickerGridEl);
    var seen = {};
    var emojis = [];
    state.suggested.concat(EXTRA_PICKER_EMOJIS).forEach(function (emoji) {
      if (seen[emoji]) return;
      seen[emoji] = true;
      emojis.push(emoji);
    });
    emojis.forEach(function (emoji) {
      var button = createElement('button', 'comments-picker-emoji', emoji);
      button.type = 'button';
      button.setAttribute('aria-label', 'React with ' + emoji);
      button.disabled = state.pendingEmoji !== null;
      button.addEventListener('click', async function () {
        var ok = await addReaction(emoji);
        if (ok) setPickerOpen(false);
      });
      pickerGridEl.appendChild(button);
    });
  }

  function setPickerOpen(open) {
    state.pickerOpen = Boolean(open);
    if (reactionsEl) {
      var addButton = reactionsEl.querySelector('.comments-reaction-add');
      if (addButton) {
        addButton.setAttribute('aria-expanded', state.pickerOpen ? 'true' : 'false');
      }
    }
    renderPicker();
  }

  function toggleReaction(emoji) {
    if (state.pendingEmoji !== null) return;
    if (state.reacted.indexOf(emoji) !== -1) {
      removeReaction(emoji);
    } else {
      addReaction(emoji);
    }
  }

  async function addReaction(emoji) {
    if (state.pendingEmoji !== null) return false;
    state.pendingEmoji = emoji;
    renderReactions();
    try {
      var data = await request('/api/reactions', {
        method: 'POST',
        body: { post: post, emoji: emoji }
      });
      state.pendingEmoji = null;
      applyReactions(data);
      if (data.counted === false) {
        setReactionStatus('You already reacted with ' + emoji + '.');
      } else {
        setReactionStatus('Reacted with ' + emoji + '.');
      }
      return true;
    } catch (error) {
      state.pendingEmoji = null;
      renderReactions();
      setReactionStatus(error.message, true);
      return false;
    }
  }

  async function removeReaction(emoji) {
    if (state.pendingEmoji !== null) return;
    state.pendingEmoji = emoji;
    renderReactions();
    try {
      var data = await request(
        '/api/reactions?post=' + encodeURIComponent(post) + '&emoji=' + encodeURIComponent(emoji),
        { method: 'DELETE' }
      );
      state.pendingEmoji = null;
      applyReactions(data);
      setReactionStatus(
        data.removed === false ? 'That reaction was not recorded.' : 'Removed your ' + emoji + ' reaction.'
      );
    } catch (error) {
      state.pendingEmoji = null;
      renderReactions();
      setReactionStatus(error.message, true);
    }
  }

  function authLink(provider, label) {
    var link = createElement('a', 'comments-auth-link', label);
    link.href = apiBase + '/api/auth/' + provider + '?returnTo=' + encodeURIComponent(location.href);
    return link;
  }

  function renderAuth() {
    if (!authEl) return;
    clearNode(authEl);
    if (state.user) {
      var userWrap = createElement('div', 'comments-auth-user');
      var avatarUrl = safeHttpUrl(state.user.avatar);
      if (avatarUrl) {
        var avatar = createElement('img', 'comments-avatar');
        avatar.src = avatarUrl;
        avatar.alt = '';
        avatar.loading = 'lazy';
        avatar.width = 32;
        avatar.height = 32;
        userWrap.appendChild(avatar);
      }
      var label = createElement('span', 'comments-auth-name');
      label.appendChild(document.createTextNode('Signed in as '));
      label.appendChild(createElement('strong', '', state.user.name || 'Reader'));
      userWrap.appendChild(label);
      var signOut = createElement('button', 'comments-signout', 'Sign out');
      signOut.type = 'button';
      signOut.addEventListener('click', signOutUser);
      userWrap.appendChild(signOut);
      authEl.appendChild(userWrap);
    } else if (state.providers.length) {
      authEl.appendChild(createElement('span', 'comments-auth-prompt', 'Sign in to comment:'));
      if (state.providers.indexOf('github') !== -1) {
        authEl.appendChild(authLink('github', 'GitHub'));
      }
      if (state.providers.indexOf('google') !== -1) {
        authEl.appendChild(authLink('google', 'Google'));
      }
    } else {
      authEl.appendChild(createElement('span', 'comments-auth-prompt', 'Sign-in is not available right now.'));
    }
    if (formEl) formEl.hidden = !state.user;
  }

  async function signOutUser() {
    try {
      await request('/api/auth/logout', { method: 'POST' });
    } catch (error) {
      setStatus(error.message, true);
      return;
    }
    state.user = null;
    renderAuth();
    setStatus('Signed out.');
  }

  function formatDate(value) {
    if (!value) return '';
    var date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value);
    try {
      return date.toLocaleDateString(undefined, {
        year: 'numeric',
        month: 'short',
        day: 'numeric'
      });
    } catch (error) {
      return date.toISOString().slice(0, 10);
    }
  }

  function renderComment(comment) {
    var item = createElement('li', 'comments-item');
    var author = comment.author && typeof comment.author === 'object' ? comment.author : {};
    var avatarUrl = safeHttpUrl(author.avatar);
    if (avatarUrl) {
      var avatar = createElement('img', 'comments-avatar');
      avatar.src = avatarUrl;
      avatar.alt = '';
      avatar.loading = 'lazy';
      avatar.width = 32;
      avatar.height = 32;
      item.appendChild(avatar);
    } else {
      var placeholder = createElement('span', 'comments-avatar comments-avatar-placeholder', '?');
      placeholder.setAttribute('aria-hidden', 'true');
      item.appendChild(placeholder);
    }

    var main = createElement('div', 'comments-item-main');
    var meta = createElement('div', 'comments-item-meta');
    var name = author.name || 'Reader';
    var profileUrl = safeHttpUrl(author.url);
    if (profileUrl) {
      var link = createElement('a', 'comments-item-author-link', name);
      link.href = profileUrl;
      link.target = '_blank';
      link.rel = 'nofollow ugc noopener noreferrer';
      meta.appendChild(link);
    } else {
      meta.appendChild(createElement('span', 'comments-item-author', name));
    }
    var time = createElement('time', 'comments-item-date', formatDate(comment.createdAt));
    if (comment.createdAt) {
      time.dateTime = comment.createdAt;
      time.title = comment.createdAt;
    }
    meta.appendChild(time);
    if (comment.own) {
      var remove = createElement('button', 'comments-delete', 'Delete');
      remove.type = 'button';
      remove.setAttribute('aria-label', 'Delete your comment');
      remove.addEventListener('click', function () {
        deleteComment(comment);
      });
      meta.appendChild(remove);
    }
    main.appendChild(meta);
    main.appendChild(createElement('div', 'comments-item-body', comment.body || ''));
    item.appendChild(main);
    return item;
  }

  function renderComments() {
    if (!listEl) return;
    clearNode(listEl);
    if (!state.comments.length) {
      listEl.appendChild(createElement('li', 'comments-empty', 'No comments yet.'));
      return;
    }
    state.comments.forEach(function (comment) {
      listEl.appendChild(renderComment(comment));
    });
  }

  async function deleteComment(comment) {
    if (!window.confirm('Delete this comment?')) return;
    try {
      await request('/api/comments/' + encodeURIComponent(comment.id), { method: 'DELETE' });
      state.comments = state.comments.filter(function (item) {
        return item !== comment;
      });
      renderComments();
      setStatus('Comment deleted.');
    } catch (error) {
      setStatus(error.message, true);
    }
  }

  async function submitComment(event) {
    event.preventDefault();
    if (!state.user) {
      setStatus('Sign in to leave a comment.', true);
      return;
    }
    var text = bodyEl ? bodyEl.value.trim() : '';
    if (!text) {
      setStatus('Write a comment before posting.', true);
      if (bodyEl) bodyEl.focus();
      return;
    }
    if (submitEl) submitEl.disabled = true;
    try {
      var data = await request('/api/comments', {
        method: 'POST',
        body: { post: post, body: text }
      });
      if (data.comment) state.comments.push(data.comment);
      if (bodyEl) bodyEl.value = '';
      renderComments();
      setStatus('Comment posted.');
    } catch (error) {
      if (error.status === 401) {
        state.user = null;
        renderAuth();
      }
      setStatus(error.message, true);
    } finally {
      if (submitEl) submitEl.disabled = false;
    }
  }

  async function submitCustomReaction(event) {
    event.preventDefault();
    var value = emojiInputEl ? emojiInputEl.value.trim() : '';
    if (!value) {
      setReactionStatus('Enter an emoji first.', true);
      if (emojiInputEl) emojiInputEl.focus();
      return;
    }
    var ok = await addReaction(value);
    if (ok) {
      if (emojiInputEl) emojiInputEl.value = '';
      setPickerOpen(false);
    }
  }

  function handleOutsideClick(event) {
    if (!state.pickerOpen) return;
    var target = event.target;
    if (pickerEl && pickerEl.contains(target)) return;
    if (target && target.closest && target.closest('.comments-reaction-add')) return;
    setPickerOpen(false);
  }

  function handleKeydown(event) {
    if (event.key === 'Escape' && state.pickerOpen) setPickerOpen(false);
  }

  async function load() {
    setStatus('Loading comments...');
    try {
      var results = await Promise.all([
        request('/api/auth/me'),
        request('/api/reactions?post=' + encodeURIComponent(post)),
        request('/api/comments?post=' + encodeURIComponent(post))
      ]);
      state.user = results[0].user || null;
      state.providers = Array.isArray(results[0].providers) ? results[0].providers : [];
      applyReactions(results[1]);
      state.comments = results[2] && Array.isArray(results[2].comments) ? results[2].comments : [];
      renderAuth();
      renderComments();
      setStatus('');
    } catch (error) {
      renderAuth();
      setStatus(error.message, true);
    }
  }

  if (formEl) formEl.addEventListener('submit', submitComment);
  if (pickerFormEl) pickerFormEl.addEventListener('submit', submitCustomReaction);
  document.addEventListener('click', handleOutsideClick);
  document.addEventListener('keydown', handleKeydown);
  load();
})();
