#import <Foundation/Foundation.h>
#import <Capacitor/Capacitor.h>

// ObjC bridge: registers the Swift NativeAudioPlugin + its methods with
// Capacitor's runtime so registerPlugin('NativeAudio') resolves on iOS.
// Drop this next to NativeAudioPlugin.swift in the App target.
CAP_PLUGIN(NativeAudioPlugin, "NativeAudio",
    CAP_PLUGIN_METHOD(prepare, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(play, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(pause, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(resume, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(seek, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(crossfadeTo, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(setQueue, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(getState, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(setNowPlayingLiked, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(ackRemoteLikes, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(songSkipped, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(notice, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(queueSongs, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(openDJ, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(setVisualizer, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(openOffline, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(reloadApp, CAPPluginReturnPromise);
)
