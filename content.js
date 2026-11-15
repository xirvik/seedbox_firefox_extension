if(typeof(net) == "undefined") var net = {};
if(!net.xirvik) net.xirvik = {};
net.xirvik.seedbox = (function(my) 
{
	my.extension = 
	{
		options: my.conf.default_options,

		init: function()
		{
			chrome.runtime.onMessage.addListener(function(request, sender, sendResponse)
			{
				if(request.type=="optionschanged")
					my.extension.options = request.options;	
			});
		},

		load: function( callback )
		{
			chrome.runtime.sendMessage( { type: 'getoptions' }, function(response)
			{
				my.extension.options = response;
				for(var i = 0; i < my.extension.options.servers.length; i++)
				{
					delete my.extension.options.servers[i].menu;
				}
				my.log("Options was retrieved.");
				if(callback)
					callback( my.extension.options );
			});
		},

		store: function( callback )
		{
			chrome.runtime.sendMessage( { type: 'setoptions', options: this.options  }, callback );
		},

		showNotification: function( theme, text, url )
		{
			chrome.runtime.sendMessage( { type: 'notification', theme: theme, text: text, url: url } );
		}
	};

	my.connect =
	{
		inProgress: false,
		tokenPattern: /^[0-9a-f]{64}$/,
		hostPattern: /^[a-z0-9-]+(\.[a-z0-9-]+)*\.xirvik\.com$/,

		isXirvikUrl: function( url )
		{
			try
			{
				var u = new URL(url);
				return( (u.protocol === 'https:') && my.connect.hostPattern.test(u.hostname) );
			}
			catch(e)
			{
				return(false);
			}
		},

		isConnectLink: function( a )
		{
			return( !!a && ((a.matches && a.matches('a[data-xirvik-extension-connect]')) ||
				(!!a.href && my.conf.confFilter.test(a.href))) );
		},

		browserLabel: function( nav )
		{
			nav = nav || navigator;
			var ua = nav.userAgent || '';
			var uad = nav.userAgentData || {};
			var brands = (uad.brands || []).map(function(b) { return(b.brand); });
			var platform = uad.platform || nav.platform || '';
			var browser = 'Browser';
			if(/Edg(e|A|iOS)?\//.test(ua) || (brands.indexOf('Microsoft Edge') >= 0))
				browser = 'Edge';
			else if(/OPR\//.test(ua) || (brands.indexOf('Opera') >= 0))
				browser = 'Opera';
			else if(brands.indexOf('Brave') >= 0)
				browser = 'Brave';
			else if(/Vivaldi\//.test(ua))
				browser = 'Vivaldi';
			else if(/Firefox\//.test(ua))
				browser = 'Firefox';
			else if(brands.indexOf('Google Chrome') >= 0)
				browser = 'Chrome';
			else if(brands.indexOf('Chromium') >= 0)
				browser = 'Chromium';
			else if(/Chrome\//.test(ua))
				browser = 'Chrome';
			else if(/Safari\//.test(ua))
				browser = 'Safari';
			var os = 'unknown OS';
			if(/Windows/i.test(platform) || /Windows/.test(ua))
				os = 'Windows';
			else if(/Android/i.test(platform) || /Android/.test(ua))
				os = 'Android';
			else if(/Chrome ?OS/i.test(platform) || /CrOS/.test(ua))
				os = 'ChromeOS';
			else if(/iPhone|iPad|iPod/.test(ua))
				os = 'iOS';
			else if(/^mac/i.test(platform) || /Macintosh|Mac OS X/.test(ua))
				os = 'macOS';
			else if(/Linux/i.test(platform) || /Linux/.test(ua))
				os = 'Linux';
			return( browser + ' on ' + os );
		},

		normalizeUrl: function( url )
		{
			return( my.addslash(String(url).trim().toLowerCase()) );
		},

		/* Returns {servers, count} with the minted token applied, or null when
		   the response is unusable. Only ruTorrent entries carry the token. */
		mergeServers: function( existing, json )
		{
			if(!json || !my.connect.tokenPattern.test(json.token) || !Array.isArray(json.servers))
				return(null);
			var list = (existing || []).slice();
			var count = 0;
			for(var k = 0; k < json.servers.length; k++)
			{
				var s = json.servers[k];
				if(!s || (typeof s.url !== 'string') || !my.connect.isXirvikUrl(s.url))
					continue;
				var client = (s.client === 'rutorrent 3.x') ? 'rutorrent' : s.client;
				if(client !== 'rutorrent')
					continue;
				var key = my.connect.normalizeUrl(s.url);
				var idx = -1;
				for(var i = 0; i < list.length; i++)
				{
					if(list[i] && list[i].url && (my.connect.normalizeUrl(list[i].url) === key))
					{
						idx = i;
						break;
					}
				}
				var entry = Object.assign({}, (idx >= 0) ? list[idx] : {},
				{
					url: s.url,
					client: client,
					descr: (typeof s.descr === 'string') ? s.descr : '',
					user: '',
					pass: '',
					token: json.token,
					token_id: json.id || '',
					token_label: json.label || ''
				});
				if(idx >= 0)
					list[idx] = entry;
				else
					list.push(entry);
				count++;
			}
			return( count ? { servers: list, count: count } : null );
		},

		errorMessage: function( status, text )
		{
			switch(status)
			{
				case 401:
					return(my.t('extension_connect_login'));
				case 403:
				{
					var json = null;
					try { json = JSON.parse(text); } catch(e) {}
					if(json && (json.error === 'expired'))
						return(my.t('extension_connect_expired'));
					break;
				}
				case 409:
					return(my.t('extension_connect_too_many'));
			}
			return( my.t('extension_connect_failed') + (status ? ' (status: ' + status + ')' : '') );
		},

		/* content.fetch runs with the page's principal, so the panel's
		   SameSite=Strict session cookie is sent; the content script's own
		   fetch would not count as same-site. */
		pageFetch: function( url, init )
		{
			if((typeof content !== 'undefined') && content && (typeof content.fetch === 'function'))
			{
				if(typeof cloneInto === 'function')
					init = cloneInto(init, content);
				return(content.fetch(url, init));
			}
			return(fetch(url, init));
		},

		mint: function()
		{
			return( my.connect.pageFetch(location.origin + '/dashboard/api/extension/tokens',
			{
				method: 'POST',
				credentials: 'same-origin',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ label: my.connect.browserLabel() })
			}).then(function( response )
			{
				var status = response.status;
				return( response.text().then(function( text )
				{
					if(status !== 201)
						throw { status: status, text: text };
					return(JSON.parse(text));
				}) );
			}) );
		},

		loadOptions: function()
		{
			return( new Promise(function( resolve ) { my.extension.load(resolve); }) );
		},

		storeOptions: function()
		{
			return( new Promise(function( resolve ) { my.extension.store(resolve); }) );
		},

		/* Build the event with the page's constructor so page listeners see
		   an ordinary page event, not a wrapped content-script object. */
		notifyPage: function()
		{
			var ev = null;
			try
			{
				if(window.wrappedJSObject && window.wrappedJSObject.CustomEvent)
					ev = new window.wrappedJSObject.CustomEvent('xirvik-extension-connected');
			}
			catch(e) {}
			window.dispatchEvent(ev || new CustomEvent('xirvik-extension-connected'));
		},

		run: function()
		{
			if(my.connect.inProgress)
				return(Promise.resolve());
			my.connect.inProgress = true;
			return( my.connect.mint().then(function( json )
			{
				return( my.connect.loadOptions().then(function()
				{
					var merged = my.connect.mergeServers(my.extension.options.servers, json);
					if(!merged)
						throw { status: 0 };
					my.extension.options.servers = merged.servers;
					return( my.connect.storeOptions().then(function()
					{
						my.notify('info', my.t('autoconfiguration_succeeded') + merged.count);
						my.connect.notifyPage();
					}) );
				}) );
			}).catch(function( err )
			{
				my.log(err);
				my.notify('error', my.connect.errorMessage(err && err.status, err && err.text));
			}).then(function()
			{
				my.connect.inProgress = false;
			}) );
		},

		onClick: function( e )
		{
			if((e.button !== 0) || e.metaKey || e.shiftKey || e.ctrlKey || e.altKey)
				return;
			if(my.extension.options && (my.extension.options.enabled === false))
				return;
			var target = e.target;
			while(target && target.tagName && (target.tagName.toLowerCase() != 'a'))
				target = target.parentNode;
			if(!my.connect.isConnectLink(target))
				return;
			e.preventDefault();
			e.stopImmediatePropagation();
			my.connect.run();
		},

		init: function()
		{
			if((location.protocol === 'https:') && my.connect.hostPattern.test(location.hostname))
				window.addEventListener('click', my.connect.onClick, true);
		}
	};

	my.extension.init();
	my.connect.init();
			
	return(my);
})(net.xirvik.seedbox || {});		