#!/usr/bin/env python3
"""Non-destructive OpenCV preprocessing worker. Emits JSON quality metrics to stdout."""
import argparse, json, os, shutil, sys
try:
    import cv2
    import numpy as np
except ImportError:
    cv2 = None

def main():
    p=argparse.ArgumentParser(); p.add_argument('input'); p.add_argument('output'); p.add_argument('--quad'); p.add_argument('--transformed'); args=p.parse_args()
    if not cv2:
        shutil.copy2(args.input,args.output)
        if args.transformed: shutil.copy2(args.input,args.transformed)
        print(json.dumps({'score':0.5,'issues':['OpenCV unavailable: original copied without processing'],'sharpness':None,'glare':None,'darkness':None,'blur':None,'processed':args.output,'calibration_applied':False,'transformed':args.transformed or None})); return
    im=cv2.imread(args.input)
    if im is None: raise SystemExit('cannot decode image')
    calibration_applied=False
    # Optional persisted four-corner crop.  This happens before *any* image
    # cleanup so the vision model receives a front-on board rather than the
    # skewed camera frame.
    if args.quad:
        raw_pts=json.loads(args.quad)
        if isinstance(raw_pts,list) and all(isinstance(point,dict) for point in raw_pts):
            raw_pts=[[point.get('x'),point.get('y')] for point in raw_pts]
        pts=np.array(raw_pts,dtype=np.float32)
        if pts.shape==(4,2):
            # Calibration is stored as normalized browser coordinates; convert
            # only at processing time so the saved quad remains resolution-free.
            if np.all(pts >= 0) and np.all(pts <= 1):
                pts[:,0] *= im.shape[1]; pts[:,1] *= im.shape[0]
            w=max(1,int(max(
                np.linalg.norm(pts[0]-pts[1]),
                np.linalg.norm(pts[2]-pts[3]),
            )))
            h=max(1,int(max(
                np.linalg.norm(pts[1]-pts[2]),
                np.linalg.norm(pts[3]-pts[0]),
            )))
            im=cv2.warpPerspective(im,cv2.getPerspectiveTransform(pts,np.array([[0,0],[w,0],[w,h],[0,h]],np.float32)),(w,h)); calibration_applied=True
    if args.transformed:
        if not cv2.imwrite(args.transformed,im): raise SystemExit('could not write transformed image')
    gray=cv2.cvtColor(im,cv2.COLOR_BGR2GRAY)
    clahe=cv2.createCLAHE(clipLimit=2.0,tileGridSize=(8,8)).apply(gray)
    clean=cv2.fastNlMeansDenoising(clahe,None,8,7,21)
    out=cv2.addWeighted(clean,1.4,cv2.GaussianBlur(clean,(0,0),2),-0.4,0)
    cv2.imwrite(args.output,out)
    blur=float(cv2.Laplacian(gray,cv2.CV_64F).var()); dark=float(gray.mean()); glare=float((gray>245).mean())
    issues=[]
    if blur<60: issues.append('blurry')
    if dark<45: issues.append('dark')
    if glare>.2: issues.append('glare')
    score=max(0,min(1,(min(blur/150,1)*.5)+(min(dark/120,1)*.4)-glare*.3))
    print(json.dumps({'score':score,'issues':issues,'sharpness':blur,'glare':glare,'darkness':1-(dark/255),'blur':max(0,1-min(blur/150,1)),'blur_variance':blur,'brightness':dark,'glare_fraction':glare,'processed':args.output,'calibration_applied':calibration_applied,'transformed':args.transformed or None}))
if __name__=='__main__': main()
